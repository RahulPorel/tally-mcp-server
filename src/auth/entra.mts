// Microsoft Entra ID v2.0 RS256 JWT + JWKS signature & claim verifier using Node's built-in crypto.

import crypto from 'node:crypto';
import type { VerifiedPrincipal } from './context.mjs';

export interface EntraVerifierOptions {
  /** Single-tenant Directory (tenant) ID (UUID or tenant identifier). */
  tenantId: string;
  /** Expected API audience(s) (e.g. api://<client-id> and/or <client-id>). */
  audience: string | string[];
  /** Delegated scope(s) or app role(s) required on the token (optional if policy authorizes via oid/roles). */
  requiredScopes?: string[];
  /** Override issuer (defaults to https://login.microsoftonline.com/<tenantId>/v2.0). */
  issuer?: string;
  /** Override JWKS URL (defaults to https://login.microsoftonline.com/<tenantId>/discovery/v2.0/keys). */
  jwksUri?: string;
  /** Clock skew tolerance in seconds for exp/nbf checks (default 60). */
  clockToleranceSec?: number;
  /** JWKS cache TTL in ms (default 6 hours). */
  jwksCacheTtlMs?: number;
  /** Minimum delay before refreshing JWKS on unknown kid (default 10s). */
  jwksRefreshCooldownMs?: number;
  /** Injectable fetch implementation (used in isolated tests without outbound network). */
  fetchImpl?: typeof fetch;
  /** Injectable clock in ms (used in tests). */
  nowMs?: () => number;
}

export interface JwkKey {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  x5c?: string[];
}

export interface JwtVerificationResult {
  ok: true;
  principal: VerifiedPrincipal;
}

export interface JwtVerificationFailure {
  ok: false;
  error: string;
}

interface CachedJwks {
  keysByKid: Map<string, crypto.KeyObject>;
  fetchedAtMs: number;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeAudience(audClaim: unknown): string[] {
  if (typeof audClaim === 'string') return [audClaim];
  if (Array.isArray(audClaim)) return audClaim.filter((v): v is string => typeof v === 'string');
  return [];
}

function normalizeStringList(claim: unknown): string[] {
  if (Array.isArray(claim)) return claim.filter((v): v is string => typeof v === 'string').map(s => s.trim()).filter(Boolean);
  if (typeof claim === 'string') return claim.split(/\s+/).map(s => s.trim()).filter(Boolean);
  return [];
}

export class EntraJwtVerifier {
  private readonly tenantId: string;
  private readonly expectedIssuer: string;
  private readonly jwksUri: string;
  private readonly audiences: Set<string>;
  private readonly requiredScopes: string[];
  private readonly clockToleranceSec: number;
  private readonly jwksCacheTtlMs: number;
  private readonly jwksRefreshCooldownMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private cache: CachedJwks | null = null;
  private lastRefreshAttemptMs = 0;
  private inflightFetch: Promise<CachedJwks> | null = null;

  constructor(options: EntraVerifierOptions) {
    const tenantId = options.tenantId.trim();
    if (!/^[A-Za-z0-9.-]{8,128}$/.test(tenantId)) {
      throw new Error('ENTRA_TENANT_ID must be a valid single-tenant directory ID.');
    }
    if (/^(common|organizations|consumers)$/i.test(tenantId)) {
      throw new Error('Multi-tenant Entra authorities ("common", "organizations", "consumers") are prohibited.');
    }

    const audList = (Array.isArray(options.audience) ? options.audience : options.audience.split(','))
      .map(s => s.trim())
      .filter(Boolean);
    if (audList.length === 0) {
      throw new Error('ENTRA_AUDIENCE must specify at least one expected token audience.');
    }

    const issuer = (options.issuer ?? `https://login.microsoftonline.com/${tenantId}/v2.0`).trim();
    const jwksUri = (options.jwksUri ?? `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`).trim();
    const parsedJwks = new URL(jwksUri);
    if (parsedJwks.protocol !== 'https:' && !options.fetchImpl) {
      throw new Error('JWKS endpoint must use HTTPS in runtime mode.');
    }
    if (!options.jwksUri && parsedJwks.hostname !== 'login.microsoftonline.com') {
      throw new Error('Default JWKS host must be login.microsoftonline.com.');
    }

    this.tenantId = tenantId;
    this.expectedIssuer = issuer;
    this.jwksUri = jwksUri;
    this.audiences = new Set(audList);
    this.requiredScopes = (options.requiredScopes ?? []).map(s => s.trim()).filter(Boolean);
    this.clockToleranceSec = Math.max(0, options.clockToleranceSec ?? 60);
    this.jwksCacheTtlMs = Math.max(1000, options.jwksCacheTtlMs ?? 6 * 60 * 60 * 1000);
    this.jwksRefreshCooldownMs = Math.max(0, options.jwksRefreshCooldownMs ?? 10_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
  }

  get issuer(): string {
    return this.expectedIssuer;
  }

  get configuredScopes(): string[] {
    return [...this.requiredScopes];
  }

  private async loadJwks(forceRefresh: boolean): Promise<CachedJwks> {
    const now = this.nowMs();
    if (!forceRefresh && this.cache && now - this.cache.fetchedAtMs < this.jwksCacheTtlMs) {
      return this.cache;
    }
    if (forceRefresh && this.cache && now - this.lastRefreshAttemptMs < this.jwksRefreshCooldownMs) {
      return this.cache;
    }
    if (this.inflightFetch) {
      return this.inflightFetch;
    }

    this.lastRefreshAttemptMs = now;
    this.inflightFetch = (async () => {
      const resp = await this.fetchImpl(this.jwksUri, {
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) {
        throw new Error(`Entra JWKS fetch failed with HTTP ${resp.status}`);
      }
      const payload = await resp.json() as { keys?: unknown };
      if (!payload || !Array.isArray(payload.keys)) {
        throw new Error('Entra JWKS response is missing keys array');
      }

      const keysByKid = new Map<string, crypto.KeyObject>();
      for (const rawKey of payload.keys) {
        const jwk = rawKey as JwkKey;
        if (!jwk || jwk.kty !== 'RSA' || !jwk.kid || !jwk.n || !jwk.e) continue;
        if (jwk.use && jwk.use !== 'sig') continue;
        try {
          const pubKey = crypto.createPublicKey({
            key: { kty: 'RSA', n: jwk.n, e: jwk.e },
            format: 'jwk',
          });
          keysByKid.set(jwk.kid, pubKey);
        } catch {
          // Skip malformed key entries cleanly.
        }
      }

      const updated: CachedJwks = { keysByKid, fetchedAtMs: this.nowMs() };
      this.cache = updated;
      return updated;
    })();

    try {
      return await this.inflightFetch;
    } finally {
      this.inflightFetch = null;
    }
  }

  private async resolveSigningKey(kid: string): Promise<crypto.KeyObject | undefined> {
    let jwks = await this.loadJwks(false);
    let key = jwks.keysByKid.get(kid);
    if (!key) {
      jwks = await this.loadJwks(true);
      key = jwks.keysByKid.get(kid);
    }
    return key;
  }

  async verifyBearerHeader(authHeader: string | undefined): Promise<JwtVerificationResult | JwtVerificationFailure> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, error: 'Missing Bearer token' };
    }
    const token = authHeader.slice(7).trim();
    return this.verifyToken(token);
  }

  async verifyToken(token: string): Promise<JwtVerificationResult | JwtVerificationFailure> {
    if (!token || token.length > 16384) {
      return { ok: false, error: 'Invalid token format' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, error: 'Malformed JWT structure' };
    }

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson(headerB64);
    const claims = decodeBase64UrlJson(payloadB64);
    if (!header || !claims) {
      return { ok: false, error: 'Unreadable JWT header or payload' };
    }

    if (header.alg !== 'RS256') {
      return { ok: false, error: 'Unsupported JWT signing algorithm' };
    }
    const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
    if (!kid) {
      return { ok: false, error: 'Missing JWT key identifier (kid)' };
    }

    let sigBuf: Buffer;
    try {
      if (!sigB64 || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
        return { ok: false, error: 'Invalid JWT signature encoding' };
      }
      sigBuf = Buffer.from(sigB64, 'base64url');
    } catch {
      return { ok: false, error: 'Invalid JWT signature encoding' };
    }

    let pubKey: crypto.KeyObject | undefined;
    try {
      pubKey = await this.resolveSigningKey(kid);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Unable to fetch signing keys' };
    }
    if (!pubKey) {
      return { ok: false, error: 'Unknown signing key' };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf-8');
    const sigOk = crypto.verify('RSA-SHA256', signingInput, pubKey, sigBuf);
    if (!sigOk) {
      return { ok: false, error: 'Invalid JWT signature' };
    }

    const nowSec = Math.floor(this.nowMs() / 1000);
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
      return { ok: false, error: 'Missing exp claim' };
    }
    if (nowSec - this.clockToleranceSec >= claims.exp) {
      return { ok: false, error: 'Token expired' };
    }
    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) {
        return { ok: false, error: 'Invalid nbf claim' };
      }
      if (nowSec + this.clockToleranceSec < claims.nbf) {
        return { ok: false, error: 'Token not yet valid' };
      }
    }

    if (claims.iss !== this.expectedIssuer) {
      return { ok: false, error: 'Invalid token issuer' };
    }
    if (typeof claims.tid === 'string' && claims.tid !== this.tenantId) {
      return { ok: false, error: 'Invalid tenant ID' };
    }

    const tokenAudiences = normalizeAudience(claims.aud);
    if (!tokenAudiences.some(a => this.audiences.has(a))) {
      return { ok: false, error: 'Invalid token audience' };
    }

    const oid = typeof claims.oid === 'string' ? claims.oid.trim() : '';
    if (!oid) {
      return { ok: false, error: 'Missing immutable oid claim' };
    }

    const scopes = normalizeStringList(claims.scp);
    const roles = normalizeStringList(claims.roles);
    const groups = normalizeStringList(claims.groups);

    if (this.requiredScopes.length > 0) {
      const granted = new Set([...scopes, ...roles]);
      const hasAny = this.requiredScopes.some(req => granted.has(req));
      if (!hasAny) {
        return { ok: false, error: 'Missing required scope or role' };
      }
    }

    const clientId = typeof claims.azp === 'string'
      ? claims.azp
      : (typeof claims.appid === 'string' ? claims.appid : undefined);

    return {
      ok: true,
      principal: {
        authType: 'entra-jwt',
        tenantId: typeof claims.tid === 'string' ? claims.tid : this.tenantId,
        objectId: oid,
        clientId,
        scopes,
        roles,
        groups,
      },
    };
  }
}
