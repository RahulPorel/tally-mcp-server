// Microsoft Entra ID v2.0 On-Behalf-Of (OBO) token exchange client.
//
// Exchanges a cryptographically verified Microsoft Teams SSO user assertion (`api://botid-<app-id>`)
// for a downstream user-scoped `Matrix3D-Tally-MCP` access token (`api://<mcp-app-id>/Tally.Read`).
// Every cached token is strictly isolated by `(tenantId, objectId)` so two employees can never
// share credentials or downstream identity.

import type { VerifiedPrincipal } from './context.mjs';
import type { EntraJwtVerifier } from './entra.mjs';

export interface EntraOboOptions {
  /** Single-tenant Directory (tenant) ID. */
  tenantId: string;
  /** Entra Application (client) ID for the Teams Bot middle-tier app. */
  clientId: string;
  /** Client secret for the Teams Bot middle-tier app (never logged or persisted to disk). */
  clientSecret: string;
  /** Target downstream scopes requested via OBO (e.g. ['api://<mcp-app-id>/Tally.Read']). */
  targetScopes: string[];
  /** Signature & claim verifier configured for inbound Teams SSO tokens. */
  ssoVerifier: EntraJwtVerifier;
  /** Override Entra token endpoint (defaults to https://login.microsoftonline.com/<tenantId>/oauth2/v2.0/token). */
  tokenEndpoint?: string;
  /** Safety margin before `exp` at which cached OBO tokens are refreshed (default 120s). */
  expiryMarginMs?: number;
  /** Maximum per-user entries retained in memory (default 500). */
  maxCacheEntries?: number;
  /** Injectable HTTP implementation (used in unit tests to forbid real network calls). */
  fetchImpl?: typeof fetch;
  /** Injectable clock in ms. */
  nowMs?: () => number;
}

export interface OboExchangeSuccess {
  ok: true;
  accessToken: string;
  expiresAtMs: number;
  principal: VerifiedPrincipal;
  cached: boolean;
}

export interface OboExchangeFailure {
  ok: false;
  status: number;
  interactionRequired: boolean;
  error: string;
}

export type OboExchangeResult = OboExchangeSuccess | OboExchangeFailure;

interface CachedOboEntry {
  accessToken: string;
  expiresAtMs: number;
  principal: VerifiedPrincipal;
}

const INTERACTION_ERROR_CODES = new Set(['interaction_required', 'consent_required', 'login_required']);

/** Resolves fully-qualified Entra API resource scopes from audience + required scope config. */
export function resolveApiResourceScopes(
  audienceCsv: string,
  requiredScopes: string[],
  fallbackAppId: string,
): string[] {
  const audienceList = audienceCsv.split(',').map(s => s.trim()).filter(Boolean);
  const apiUriBase = (audienceList.find(a => a.includes('://')) ?? `api://${fallbackAppId.trim()}`).replace(/\/+$/, '');
  if (requiredScopes.length > 0) {
    return requiredScopes.map(s => (s.includes('://') ? s : `${apiUriBase}/${s.replace(/^\/+/, '')}`));
  }
  return [`${apiUriBase}/Tally.Read`];
}

function isInteractionRequiredError(payload: Record<string, unknown>): boolean {
  const error = typeof payload.error === 'string' ? payload.error.trim().toLowerCase() : '';
  if (INTERACTION_ERROR_CODES.has(error)) return true;
  const suberror = typeof payload.suberror === 'string' ? payload.suberror.trim().toLowerCase() : '';
  if (suberror === 'consent_required' || suberror === 'user_interaction_required') return true;
  const codes = Array.isArray(payload.error_codes) ? payload.error_codes : [];
  // AADSTS65001 = delegated consent missing; AADSTS50076 / 50079 = MFA / CA step-up required.
  return codes.some(code => code === 65001 || code === 50076 || code === 50079);
}

/** Exchanging verified single-tenant Teams SSO JWTs for user-scoped Tally MCP OBO JWTs. */
export class EntraOboClient {
  private readonly tenantId: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly targetScopes: string[];
  private readonly ssoVerifier: EntraJwtVerifier;
  private readonly tokenEndpoint: string;
  private readonly expiryMarginMs: number;
  private readonly maxCacheEntries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private readonly cache = new Map<string, CachedOboEntry>();
  private readonly inflight = new Map<string, Promise<OboExchangeResult>>();

  constructor(options: EntraOboOptions) {
    const tenantId = options.tenantId.trim();
    if (!/^[A-Za-z0-9.-]{8,128}$/.test(tenantId) || /^(common|organizations|consumers)$/i.test(tenantId)) {
      throw new Error('EntraOboClient requires a valid single-tenant ENTRA_TENANT_ID.');
    }
    const clientId = options.clientId.trim();
    const clientSecret = options.clientSecret;
    if (!clientId || !clientSecret) {
      throw new Error('EntraOboClient requires non-empty TEAMS_BOT_APP_ID and TEAMS_BOT_APP_SECRET.');
    }
    const targetScopes = options.targetScopes.map(s => s.trim()).filter(Boolean);
    if (targetScopes.length === 0) {
      throw new Error('EntraOboClient requires at least one downstream target scope.');
    }

    const tokenEndpoint = (options.tokenEndpoint ?? `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`).trim();
    const parsedEndpoint = new URL(tokenEndpoint);
    if (parsedEndpoint.protocol !== 'https:' && !options.fetchImpl) {
      throw new Error('Entra OBO token endpoint must use HTTPS.');
    }

    this.tenantId = tenantId;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.targetScopes = targetScopes;
    this.ssoVerifier = options.ssoVerifier;
    this.tokenEndpoint = tokenEndpoint;
    this.expiryMarginMs = Math.max(0, options.expiryMarginMs ?? 120_000);
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? 500);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  evictPrincipal(tenantId: string, objectId: string): void {
    this.cache.delete(`${tenantId}:${objectId}`);
  }

  private cacheKeyFor(principal: VerifiedPrincipal): string {
    return `${principal.tenantId}:${principal.objectId}`;
  }

  private readCache(key: string): CachedOboEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs - this.expiryMarginMs <= this.nowMs()) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh insertion order for LRU eviction.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private writeCache(key: string, entry: CachedOboEntry): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, entry);
  }

  /** Verifies an inbound Teams SSO JWT and exchanges it for a downstream user-scoped OBO JWT. */
  async exchangeSsoToken(ssoToken: string): Promise<OboExchangeResult> {
    const trimmed = typeof ssoToken === 'string' ? ssoToken.trim() : '';
    if (!trimmed) {
      return { ok: false, status: 401, interactionRequired: true, error: 'Missing Teams SSO token' };
    }

    const verified = await this.ssoVerifier.verifyToken(trimmed);
    if (!verified.ok) {
      return { ok: false, status: 401, interactionRequired: false, error: `Invalid Teams SSO token: ${verified.error}` };
    }
    if (verified.principal.tenantId !== this.tenantId) {
      return { ok: false, status: 403, interactionRequired: false, error: 'Tenant mismatch on Teams SSO token' };
    }

    const principal = verified.principal;
    const key = this.cacheKeyFor(principal);
    const cached = this.readCache(key);
    if (cached) {
      return {
        ok: true,
        accessToken: cached.accessToken,
        expiresAtMs: cached.expiresAtMs,
        principal: cached.principal,
        cached: true,
      };
    }

    const existingInflight = this.inflight.get(key);
    if (existingInflight) {
      return existingInflight;
    }

    const runExchange = this.performOboExchange(trimmed, key, principal);
    this.inflight.set(key, runExchange);
    try {
      return await runExchange;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async performOboExchange(
    ssoToken: string,
    cacheKey: string,
    principal: VerifiedPrincipal,
  ): Promise<OboExchangeResult> {
    try {
      const resp = await this.fetchImpl(this.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: ssoToken,
          requested_token_use: 'on_behalf_of',
          scope: this.targetScopes.join(' '),
        }).toString(),
      });

      const payload = await resp.json().catch(() => ({})) as Record<string, unknown>;
      if (!resp.ok) {
        const interactionRequired = isInteractionRequiredError(payload);
        const errorCode = typeof payload.error === 'string' ? payload.error : `http_${resp.status}`;
        return {
          ok: false,
          status: resp.status >= 500 ? 502 : 401,
          interactionRequired,
          error: `Entra OBO exchange failed (${errorCode})`,
        };
      }

      const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
      if (!accessToken) {
        return {
          ok: false,
          status: 502,
          interactionRequired: false,
          error: 'Entra OBO response omitted access_token',
        };
      }

      const expiresInSec = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
        ? payload.expires_in
        : 3600;
      const expiresAtMs = this.nowMs() + expiresInSec * 1000;
      this.writeCache(cacheKey, { accessToken, expiresAtMs, principal });

      return {
        ok: true,
        accessToken,
        expiresAtMs,
        principal,
        cached: false,
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        interactionRequired: false,
        error: err instanceof Error ? err.message : 'Network error during Entra OBO exchange',
      };
    }
  }
}
