// Browser OIDC Authorization Code + PKCE (S256) session helper for /reports/* in entra-jwt mode.
//
// Lets authenticated Microsoft 365 employees click Excel/PDF report download links directly from
// chat without weakening owner-only Entra verification (`ownerOid` + `tenantId`).

import crypto from 'node:crypto';
import type { VerifiedPrincipal } from './context.mjs';
import type { EntraJwtVerifier } from './entra.mjs';

export interface EntraBrowserAuthOptions {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
  verifier: EntraJwtVerifier;
  cookieSecret?: Buffer;
  sessionTtlMs?: number;
  authorizeEndpoint?: string;
  tokenEndpoint?: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export interface BrowserSessionIdentity {
  objectId: string;
  tenantId: string;
  exp: number;
}

interface OidcStatePayload {
  state: string;
  codeVerifier: string;
  nextPath: string;
  exp: number;
}

export type CallbackExchangeResult =
  | {
      ok: true;
      principal: VerifiedPrincipal;
      sessionCookieValue: string;
      nextPath: string;
      maxAgeSec: number;
    }
  | {
      ok: false;
      error: string;
    };

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export class EntraBrowserAuth {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly scopes: string[];
  private readonly verifier: EntraJwtVerifier;
  private readonly cookieSecret: Buffer;
  private readonly sessionTtlMs: number;
  private readonly authorizeEndpoint: string;
  private readonly tokenEndpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(options: EntraBrowserAuthOptions) {
    const tenantId = options.tenantId.trim();
    if (!tenantId || /^(common|organizations|consumers)$/i.test(tenantId)) {
      throw new Error('EntraBrowserAuth requires a single-tenant ENTRA_TENANT_ID.');
    }
    const clientId = options.clientId.trim();
    const clientSecret = options.clientSecret;
    const redirectUri = options.redirectUri.trim();
    if (!clientId || !clientSecret) {
      throw new Error('EntraBrowserAuth requires non-empty ENTRA_CLIENT_ID and ENTRA_CLIENT_SECRET.');
    }
    const parsedRedirect = new URL(redirectUri);
    const isLoopback = parsedRedirect.hostname === '127.0.0.1' || parsedRedirect.hostname === 'localhost';
    if (parsedRedirect.protocol !== 'https:' && !isLoopback) {
      throw new Error('ENTRA_REPORT_REDIRECT_URI must use HTTPS (except localhost in local tests).');
    }

    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.scopes = options.scopes.length > 0 ? options.scopes : ['openid', 'profile', `api://${clientId}/Tally.Read`];
    this.verifier = options.verifier;
    this.cookieSecret = options.cookieSecret ?? crypto.randomBytes(32);
    this.sessionTtlMs = Math.max(60_000, options.sessionTtlMs ?? 60 * 60 * 1000);
    this.authorizeEndpoint = (options.authorizeEndpoint ?? `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`).trim();
    this.tokenEndpoint = (options.tokenEndpoint ?? `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`).trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
  }

  private seal<T extends object>(purpose: string, payload: T): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.cookieSecret)
      .update(`${purpose}:${body}`)
      .digest('base64url');
    return `${body}.${sig}`;
  }

  private unseal<T extends { exp?: unknown }>(purpose: string, token: unknown): T | null {
    if (typeof token !== 'string' || !token) return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!body || !sig) return null;

    const expected = crypto
      .createHmac('sha256', this.cookieSecret)
      .update(`${purpose}:${body}`)
      .digest('base64url');
    if (!safeCompareStrings(sig, expected)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) {
        return null;
      }
      if (parsed.exp <= this.nowMs()) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  createLoginRedirect(nextPath: string): { authorizeUrl: string; oidcCookieValue: string } {
    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const oidcPayload: OidcStatePayload = {
      state,
      codeVerifier,
      nextPath,
      exp: this.nowMs() + 5 * 60 * 1000,
    };

    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      response_mode: 'query',
      scope: this.scopes.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      authorizeUrl: `${this.authorizeEndpoint}?${params.toString()}`,
      oidcCookieValue: this.seal('oidc', oidcPayload),
    };
  }

  async exchangeCallback(input: {
    code: unknown;
    state: unknown;
    rawOidcCookie: unknown;
  }): Promise<CallbackExchangeResult> {
    if (typeof input.code !== 'string' || !input.code.trim() || typeof input.state !== 'string' || !input.state.trim()) {
      return { ok: false, error: 'Missing authorization code or state.' };
    }

    const sealedState = this.unseal<OidcStatePayload>('oidc', input.rawOidcCookie);
    if (!sealedState || !safeCompareStrings(input.state.trim(), sealedState.state)) {
      return { ok: false, error: 'Invalid or expired sign-in state cookie.' };
    }

    let tokenJson: Record<string, unknown>;
    try {
      const resp = await this.fetchImpl(this.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: this.clientId,
          client_secret: this.clientSecret,
          code: input.code.trim(),
          redirect_uri: this.redirectUri,
          code_verifier: sealedState.codeVerifier,
        }).toString(),
      });
      if (!resp.ok) {
        return { ok: false, error: `Entra token exchange failed with HTTP ${resp.status}.` };
      }
      tokenJson = (await resp.json()) as Record<string, unknown>;
    } catch {
      return { ok: false, error: 'Unable to reach Entra token endpoint.' };
    }

    const accessToken = typeof tokenJson.access_token === 'string' ? tokenJson.access_token.trim() : '';
    if (!accessToken) {
      return { ok: false, error: 'Entra token response did not include an access token.' };
    }

    const verified = await this.verifier.verifyToken(accessToken);
    if (!verified.ok) {
      return { ok: false, error: verified.error };
    }

    const sessionPayload: BrowserSessionIdentity = {
      objectId: verified.principal.objectId,
      tenantId: verified.principal.tenantId,
      exp: this.nowMs() + this.sessionTtlMs,
    };

    return {
      ok: true,
      principal: verified.principal,
      sessionCookieValue: this.seal('report-session', sessionPayload),
      nextPath: sealedState.nextPath,
      maxAgeSec: Math.max(60, Math.floor(this.sessionTtlMs / 1000)),
    };
  }

  verifySessionCookie(rawCookie: unknown): BrowserSessionIdentity | undefined {
    const parsed = this.unseal<BrowserSessionIdentity>('report-session', rawCookie);
    if (!parsed || typeof parsed.objectId !== 'string' || !parsed.objectId || typeof parsed.tenantId !== 'string' || !parsed.tenantId) {
      return undefined;
    }
    return parsed;
  }
}
