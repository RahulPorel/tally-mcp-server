// Microsoft Bot Framework / Azure Bot incoming request authentication and Teams activity validation.
//
// Verifies RS256 Bot Connector JWTs against Bot Framework / Entra OpenID JWKS metadata and enforces
// strict single-tenant Microsoft Teams invariants (`channelId === 'msteams'`, `tenantId`, and
// allowlisted HTTPS `serviceUrl`) before any OBO exchange or MCP call can execute.

import crypto from 'node:crypto';

export interface TeamsActivity {
  type: string;
  id?: string;
  name?: string;
  channelId: string;
  serviceUrl: string;
  text?: string;
  value?: unknown;
  from: {
    id: string;
    name?: string;
    aadObjectId?: string;
  };
  recipient?: {
    id: string;
    name?: string;
  };
  conversation: {
    id: string;
    tenantId?: string;
    isGroup?: boolean;
  };
  channelData?: {
    tenant?: {
      id?: string;
    };
  };
}

export interface BotAuthOptions {
  /** Single-tenant Directory (tenant) ID expected in Teams activity tenant metadata. */
  tenantId: string;
  /** Azure Bot Application (client) ID expected in incoming JWT `aud` claim. */
  botAppId: string;
  /** OpenID discovery URL (defaults to Bot Framework global OpenID config). */
  openIdMetadataUrl?: string;
  /** Optional explicit JWKS URL (skips OpenID metadata fetch when set). */
  jwksUri?: string;
  /** Optional extra single-tenant Entra JWKS URI (defaults to tenant discovery v2.0 keys). */
  entraJwksUri?: string;
  /** Clock skew tolerance in seconds (default 60). */
  clockToleranceSec?: number;
  /** JWKS cache TTL in ms (default 6 hours). */
  jwksCacheTtlMs?: number;
  /** Allow loopback HTTP serviceUrl strictly in local automated tests (default false). */
  allowLoopbackServiceUrlForTests?: boolean;
  /** Injectable HTTP implementation (used in isolated tests without outbound network). */
  fetchImpl?: typeof fetch;
  /** Injectable clock in ms. */
  nowMs?: () => number;
}

export type BotJwtCheckResult =
  | { ok: true; issuer: string; appId?: string }
  | { ok: false; error: string };

export type ActivityCheckResult =
  | { ok: true; activity: TeamsActivity; tenantId: string }
  | { ok: false; status: number; error: string };

interface JwkEntry {
  kty?: string;
  kid?: string;
  use?: string;
  n?: string;
  e?: string;
}

interface CachedJwks {
  keysByKid: Map<string, crypto.KeyObject>;
  fetchedAtMs: number;
}

const ALLOWED_SERVICE_HOST_SUFFIXES = [
  '.botframework.com',
  '.trafficmanager.net',
  '.botframework.azure.us',
];

/** Returns true only when `rawUrl` targets an approved Microsoft Bot Framework Teams service host. */
export function isAllowedServiceUrl(rawUrl: unknown, allowLoopbackForTests = false): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (allowLoopbackForTests && parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return true;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.port && parsed.port !== '443') return false;
  return host === 'botframework.com'
    || ALLOWED_SERVICE_HOST_SUFFIXES.some(suffix => host.endsWith(suffix));
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeAudience(claim: unknown): string[] {
  if (typeof claim === 'string') return [claim];
  if (Array.isArray(claim)) return claim.filter((item): item is string => typeof item === 'string');
  return [];
}

/** Validates incoming Teams `POST /api/messages` activity payloads (channel, tenant, serviceUrl). */
export function validateTeamsActivity(
  rawBody: unknown,
  expectedTenantId: string,
  allowLoopbackServiceUrlForTests = false,
): ActivityCheckResult {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, status: 400, error: 'Invalid Bot Framework activity payload' };
  }
  const obj = rawBody as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim() : '';
  const channelId = typeof obj.channelId === 'string' ? obj.channelId.trim() : '';
  const serviceUrl = typeof obj.serviceUrl === 'string' ? obj.serviceUrl.trim() : '';
  const from = obj.from && typeof obj.from === 'object' ? (obj.from as Record<string, unknown>) : null;
  const conversation = obj.conversation && typeof obj.conversation === 'object'
    ? (obj.conversation as Record<string, unknown>)
    : null;
  const channelData = obj.channelData && typeof obj.channelData === 'object'
    ? (obj.channelData as Record<string, unknown>)
    : null;
  const tenant = channelData?.tenant && typeof channelData.tenant === 'object'
    ? (channelData.tenant as Record<string, unknown>)
    : null;

  if (!type || !from || typeof from.id !== 'string' || !from.id.trim() || !conversation || typeof conversation.id !== 'string' || !conversation.id.trim()) {
    return { ok: false, status: 400, error: 'Missing required Bot Framework activity fields' };
  }
  if (channelId !== 'msteams') {
    return { ok: false, status: 403, error: 'Only Microsoft Teams channel activities are permitted' };
  }
  const tenantId = typeof tenant?.id === 'string'
    ? tenant.id.trim()
    : (typeof conversation.tenantId === 'string' ? conversation.tenantId.trim() : '');
  if (!tenantId || tenantId !== expectedTenantId) {
    return { ok: false, status: 403, error: 'Invalid or missing Teams tenant identifier' };
  }
  if (!isAllowedServiceUrl(serviceUrl, allowLoopbackServiceUrlForTests)) {
    return { ok: false, status: 403, error: 'Untrusted Bot Framework serviceUrl' };
  }

  return {
    ok: true,
    tenantId,
    activity: obj as unknown as TeamsActivity,
  };
}

/** Verifies Bot Framework / Single-Tenant Azure Bot JWT Bearer headers using OpenID/JWKS. */
export class BotFrameworkAuth {
  readonly tenantId: string;
  readonly botAppId: string;
  readonly allowLoopbackServiceUrlForTests: boolean;

  private readonly openIdMetadataUrl: string;
  private readonly explicitJwksUri?: string;
  private readonly entraJwksUri: string;
  private readonly botIssuers: Set<string>;
  private readonly entraIssuers: Set<string>;
  private readonly clockToleranceSec: number;
  private readonly jwksCacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private discoveredBotJwksUri?: string;
  private readonly jwksCache = new Map<string, CachedJwks>();
  private readonly inflightJwks = new Map<string, Promise<CachedJwks>>();

  constructor(options: BotAuthOptions) {
    const tenantId = options.tenantId.trim();
    if (!/^[A-Za-z0-9.-]{8,128}$/.test(tenantId) || /^(common|organizations|consumers)$/i.test(tenantId)) {
      throw new Error('BotFrameworkAuth requires a valid single-tenant ENTRA_TENANT_ID.');
    }
    const botAppId = options.botAppId.trim();
    if (!botAppId) {
      throw new Error('BotFrameworkAuth requires a non-empty TEAMS_BOT_APP_ID.');
    }

    const openIdMetadataUrl = (options.openIdMetadataUrl
      ?? 'https://login.botframework.com/v1/.well-known/openidconfiguration').trim();
    const parsedMeta = new URL(openIdMetadataUrl);
    if (parsedMeta.protocol !== 'https:' && !options.fetchImpl) {
      throw new Error('Bot Framework OpenID metadata URL must use HTTPS.');
    }

    this.tenantId = tenantId;
    this.botAppId = botAppId;
    this.openIdMetadataUrl = openIdMetadataUrl;
    this.explicitJwksUri = options.jwksUri?.trim() || undefined;
    this.entraJwksUri = (options.entraJwksUri
      ?? `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`).trim();
    this.botIssuers = new Set(['https://api.botframework.com']);
    this.entraIssuers = new Set([
      `https://login.microsoftonline.com/${tenantId}/v2.0`,
      `https://sts.windows.net/${tenantId}/`,
    ]);
    this.clockToleranceSec = Math.max(0, options.clockToleranceSec ?? 60);
    this.jwksCacheTtlMs = Math.max(1000, options.jwksCacheTtlMs ?? 6 * 60 * 60 * 1000);
    this.allowLoopbackServiceUrlForTests = Boolean(options.allowLoopbackServiceUrlForTests);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
  }

  private async resolveBotJwksUri(): Promise<string> {
    if (this.explicitJwksUri) return this.explicitJwksUri;
    if (this.discoveredBotJwksUri) return this.discoveredBotJwksUri;

    const resp = await this.fetchImpl(this.openIdMetadataUrl, {
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`Bot OpenID metadata fetch failed with HTTP ${resp.status}`);
    }
    const meta = await resp.json() as { jwks_uri?: unknown };
    const jwksUri = typeof meta.jwks_uri === 'string' ? meta.jwks_uri.trim() : '';
    if (!jwksUri) {
      throw new Error('Bot OpenID metadata is missing jwks_uri');
    }
    const parsedJwks = new URL(jwksUri);
    if (parsedJwks.protocol !== 'https:' && !this.allowLoopbackServiceUrlForTests) {
      throw new Error('Bot JWKS URL must use HTTPS.');
    }
    this.discoveredBotJwksUri = jwksUri;
    return jwksUri;
  }

  private async loadJwks(jwksUri: string, forceRefresh: boolean): Promise<CachedJwks> {
    const now = this.nowMs();
    const existing = this.jwksCache.get(jwksUri);
    if (!forceRefresh && existing && now - existing.fetchedAtMs < this.jwksCacheTtlMs) {
      return existing;
    }
    if (forceRefresh && existing && now - existing.fetchedAtMs < 10_000) {
      return existing;
    }
    const active = this.inflightJwks.get(jwksUri);
    if (active) return active;

    const promise = (async () => {
      const resp = await this.fetchImpl(jwksUri, {
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) {
        throw new Error(`Bot JWKS fetch failed with HTTP ${resp.status}`);
      }
      const payload = await resp.json() as { keys?: unknown };
      if (!payload || !Array.isArray(payload.keys)) {
        throw new Error('Bot JWKS response missing keys array');
      }
      const keysByKid = new Map<string, crypto.KeyObject>();
      for (const raw of payload.keys) {
        const jwk = raw as JwkEntry;
        if (!jwk || jwk.kty !== 'RSA' || !jwk.kid || !jwk.n || !jwk.e) continue;
        if (jwk.use && jwk.use !== 'sig') continue;
        try {
          keysByKid.set(
            jwk.kid,
            crypto.createPublicKey({
              key: { kty: 'RSA', n: jwk.n, e: jwk.e },
              format: 'jwk',
            }),
          );
        } catch {
          // Ignore malformed JWKs.
        }
      }
      const cacheEntry: CachedJwks = { keysByKid, fetchedAtMs: this.nowMs() };
      this.jwksCache.set(jwksUri, cacheEntry);
      return cacheEntry;
    })();

    this.inflightJwks.set(jwksUri, promise);
    try {
      return await promise;
    } finally {
      this.inflightJwks.delete(jwksUri);
    }
  }

  private async resolveKeyForIssuer(issuer: string, kid: string): Promise<crypto.KeyObject | undefined> {
    const jwksUri = this.entraIssuers.has(issuer)
      ? this.entraJwksUri
      : await this.resolveBotJwksUri();
    let jwks = await this.loadJwks(jwksUri, false);
    let key = jwks.keysByKid.get(kid);
    if (!key) {
      jwks = await this.loadJwks(jwksUri, true);
      key = jwks.keysByKid.get(kid);
    }
    return key;
  }

  /** Verifies incoming Bot Framework `Authorization: Bearer ...` header. */
  async verifyBearerHeader(authHeader: string | undefined): Promise<BotJwtCheckResult> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, error: 'Missing Bot Framework Bearer token' };
    }
    const token = authHeader.slice(7).trim();
    if (!token || token.length > 16384) {
      return { ok: false, error: 'Invalid Bot Framework token length' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, error: 'Malformed Bot Framework JWT' };
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson(headerB64);
    const claims = decodeBase64UrlJson(payloadB64);
    if (!header || !claims) {
      return { ok: false, error: 'Unreadable Bot Framework JWT payload' };
    }
    if (header.alg !== 'RS256') {
      return { ok: false, error: 'Unsupported Bot Framework JWT algorithm' };
    }
    const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
    if (!kid) {
      return { ok: false, error: 'Missing Bot Framework JWT kid' };
    }

    const issuer = typeof claims.iss === 'string' ? claims.iss.trim() : '';
    if (!this.botIssuers.has(issuer) && !this.entraIssuers.has(issuer)) {
      return { ok: false, error: 'Untrusted Bot Framework JWT issuer' };
    }

    let sigBuf: Buffer;
    try {
      if (!sigB64 || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
        return { ok: false, error: 'Invalid Bot Framework JWT signature encoding' };
      }
      sigBuf = Buffer.from(sigB64, 'base64url');
    } catch {
      return { ok: false, error: 'Invalid Bot Framework JWT signature encoding' };
    }

    let key: crypto.KeyObject | undefined;
    try {
      key = await this.resolveKeyForIssuer(issuer, kid);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Unable to load Bot signing keys' };
    }
    if (!key) {
      return { ok: false, error: 'Unknown Bot Framework signing key' };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf-8');
    if (!crypto.verify('RSA-SHA256', signingInput, key, sigBuf)) {
      return { ok: false, error: 'Invalid Bot Framework JWT signature' };
    }

    const nowSec = Math.floor(this.nowMs() / 1000);
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowSec - this.clockToleranceSec >= claims.exp) {
      return { ok: false, error: 'Bot Framework JWT expired' };
    }
    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || nowSec + this.clockToleranceSec < claims.nbf) {
        return { ok: false, error: 'Bot Framework JWT not yet valid' };
      }
    }

    const audiences = normalizeAudience(claims.aud);
    if (!audiences.includes(this.botAppId)) {
      return { ok: false, error: 'Bot Framework JWT audience mismatch' };
    }

    if (typeof claims.tid === 'string' && claims.tid !== this.tenantId) {
      return { ok: false, error: 'Bot Framework JWT tenant mismatch' };
    }

    const appId = typeof claims.azp === 'string'
      ? claims.azp
      : (typeof claims.appid === 'string' ? claims.appid : undefined);
    return { ok: true, issuer, appId };
  }
}
