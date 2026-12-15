import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerMcpServer, getHttpStatusReport, isStatusEndpointEnabled } from './mcp.mjs';
import { parseIntEnv } from './utility.mjs';
import * as store from './oauth-store.mjs';
import { FailedAttemptBackoff, parseTrustProxy, type BackoffOptions } from './auth-backoff.mjs';
import {
  parseCookieHeader,
  parseReportDownloadAuthMode,
  ReportStore,
  type ReportDownloadAuthMode,
} from './reports/store.mjs';

// The Express application for remote (HTTP) mode: MCP transport + the OAuth endpoints in front of it.
// Building it is free of process-level side effects (no dotenv, no listen, no exit) so it can be
// constructed in tests; src/server.mts owns startup, binding and shutdown.

export interface HttpAppOptions {
  /** OAuth password a human types on the authorize page. Required. */
  password: string;
  /** Optional ADMIN_SECRET. */
  adminSecret?: string;
  /** Public base URL of this server (MCP_DOMAIN). */
  mcpDomain: string;
  /** Directory holding .oauth-clients.json / .oauth-tokens.json and authorize.html. */
  stateDir: string;
  /** Comma-separated CORS allow-list (CORS_ORIGINS); defaults to mcpDomain. */
  corsOrigins?: string;
  /** REQUIRE_ADMIN_SECRET_FOR_REGISTRATION: /register only with the admin secret. Default false. */
  requireAdminSecretForRegistration?: boolean;
  /** OAUTH_REDIRECT_SCHEMES: extra private-use redirect schemes, comma-separated. */
  redirectSchemes?: string;
  /** TRUST_PROXY, raw. Unset trusts X-Forwarded-For from loopback proxies only. See auth-backoff.mts. */
  trustProxy?: string;
  /** Global failed-password backoff tuning (AUTH_BACKOFF_*). */
  authBackoff?: BackoffOptions;
  /** Per-IP limit on the auth endpoints (AUTH_RATE_LIMIT_MAX / AUTH_RATE_LIMIT_WINDOW_MS). */
  authRateLimitMax?: number;
  authRateLimitWindowMs?: number;
  /** OAUTH_MAX_CLIENTS: cap on registered clients; idle ones are evicted first. Default 500. */
  maxClients?: number;
  /** Optional shared ReportStore for generated Excel workbooks. */
  reportStore?: ReportStore;
  /** Download authorization mode for /reports/:id ('session-or-password' | 'signed-token'). */
  reportDownloadAuthMode?: ReportDownloadAuthMode;
}

export interface HttpApp {
  app: express.Express;
  reportStore: ReportStore;
  /** Stops the periodic cleanup timer and closes any open MCP transports. */
  close: () => void;
}

export function createHttpApp(options: HttpAppOptions): HttpApp {
const mcpDomain = options.mcpDomain;
const __dirname = options.stateDir;
const app = express();
// Whose X-Forwarded-For to believe. Default: only a proxy on this machine (tunnel / reverse proxy);
// a client connecting directly cannot choose the address the rate limiter sees.
const trustProxy = parseTrustProxy(options.trustProxy);
app.set('trust proxy', trustProxy);
console.log(`[security] trust proxy: ${trustProxy === false ? 'off' : trustProxy}`);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Security headers — allow inline scripts for authorize.html
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
    }
  }
}));

// CORS — restrict to allowed origins
const allowedOrigins = (options.corsOrigins ? options.corsOrigins.split(',') : [mcpDomain])
  .map(o => o.trim())
  .filter(Boolean);
app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (server-to-server, MCP clients). For disallowed browser
    // origins (including 'null'), withhold CORS headers cleanly instead of throwing a 500 Error so
    // non-CORS navigations and <form> POSTs never crash or leak stack traces.
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true
}));

// Rate limiting on auth endpoints
const authRateLimiter = rateLimit({
  windowMs: options.authRateLimitWindowMs ?? parseIntEnv(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 60000),
  max: options.authRateLimitMax ?? parseIntEnv(process.env.AUTH_RATE_LIMIT_MAX, 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, try again later' }
});

// Generous per-IP limiter on report downloads so human clicks work freely while throttling abuse.
const reportDownloadRateLimiter = rateLimit({
  windowMs: options.authRateLimitWindowMs ?? parseIntEnv(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 60000),
  max: parseIntEnv(process.env.REPORT_RATE_LIMIT_MAX, 60),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many report download requests, try again later' }
});

const authPassword = options.password;

// Failed-attempt backoff shared by ALL clients, one per secret. The per-IP limiter above slows a
// single address; these bound guessing that is spread across many (or spoofed) addresses.
const passwordBackoff = new FailedAttemptBackoff(options.authBackoff);
const adminSecretBackoff = new FailedAttemptBackoff(options.authBackoff);
const tooManyAttempts = (res: express.Response, retryAfterMs: number) => {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return res.status(429).header('Retry-After', String(seconds)).json({
    error: 'Too many failed attempts, try again later',
    retry_after: seconds,
  });
};

// Optional ADMIN_SECRET — if set, can be used to validate manual client registration
const adminSecret = options.adminSecret || '';

// Constant-time string comparison to prevent timing attacks
const safeCompare = (a: unknown, b: unknown): boolean => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

// Registration policy (see /register).
const registrationRequiresSecret = options.requireAdminSecretForRegistration === true;
const redirectSchemes = store.parseRedirectSchemes(options.redirectSchemes);
if (adminSecret && !registrationRequiresSecret) {
  console.log('[oauth] ADMIN_SECRET is set but client registration is open (dynamic registration). ' +
    'Set REQUIRE_ADMIN_SECRET_FOR_REGISTRATION=true to require it.');
}

const clientsFilePath = path.join(__dirname, '.oauth-clients.json');
// Bearer + refresh secrets are persisted so a server restart / redeploy doesn't drop live sessions
// (which would force every connected client to re-authenticate). Same directory + trust level as
// .oauth-clients.json, which already persists client secrets.
const tokensFilePath = path.join(__dirname, '.oauth-tokens.json');

const registeredClients = store.loadClients(clientsFilePath);
console.log(`[oauth] Loaded ${registeredClients.size} persisted client(s)`);
const saveClients = () => store.saveClients(clientsFilePath, registeredClients);
const authorizationCodes = new Map<string, store.AuthorizationCode>();

// Persisted token store: access + refresh tokens survive a restart so existing sessions stay valid.
const { accessTokens, refreshTokens } = store.loadTokens(tokensFilePath);
const saveTokens = () => store.saveTokens(tokensFilePath, { accessTokens, refreshTokens });
console.log(`[oauth] Loaded ${accessTokens.size} access + ${refreshTokens.size} refresh token(s)`);

const transports = new Map<string, StreamableHTTPServerTransport>();
const reportDownloadAuthMode = options.reportDownloadAuthMode ?? parseReportDownloadAuthMode(process.env.REPORT_DOWNLOAD_AUTH);
const reportStore = options.reportStore ?? new ReportStore({
  ttlMs: parseIntEnv(process.env.REPORT_TTL_MS, 900000),
  maxReports: parseIntEnv(process.env.REPORT_MAX_COUNT, 50),
  maxTotalBytes: parseIntEnv(process.env.REPORT_MAX_BYTES, 50 * 1024 * 1024),
});

// Helper function to generate secure tokens
const generateSecureToken = (bytes: number = 32): string => {
  return crypto.randomBytes(bytes).toString('base64url');
};

// Helper function to verify PKCE
const verifyPKCE = (verifier: string, challenge: string, method: string): boolean => {
  if (method !== 'S256') return false;

  const hash = crypto.createHash('sha256').update(verifier).digest('base64url');
  return hash === challenge;
};

// Cleanup expired items periodically
const cleanupTimer = setInterval(() => {
  const now = Date.now();

  // Clean expired auth codes
  for (const [code, data] of authorizationCodes) {
    if (data.expires_at < now) {
      authorizationCodes.delete(code);
    }
  }

  // Clean expired access + refresh tokens, persisting the store if anything changed.
  let tokensChanged = false;
  for (const [token, data] of accessTokens) {
    if (data.expires_at < now) { accessTokens.delete(token); tokensChanged = true; }
  }
  for (const [token, data] of refreshTokens) {
    if (data.expires_at < now) { refreshTokens.delete(token); tokensChanged = true; }
  }
  if (tokensChanged) saveTokens();
  reportStore.pruneExpired();

}, parseIntEnv(process.env.TOKEN_CLEANUP_INTERVAL_MS, 60000)); // default every minute
cleanupTimer.unref(); // housekeeping only — the listening socket is what keeps the process alive

// Clients that hold something worth keeping: a live token or a pending authorization code.
const maxClients = Math.max(1, options.maxClients ?? parseIntEnv(process.env.OAUTH_MAX_CLIENTS, 500));
const clientsInUse = (): Set<string> => {
  const now = Date.now();
  const inUse = new Set<string>();
  for (const t of accessTokens.values()) if (t.expires_at > now) inUse.add(t.client_id);
  for (const t of refreshTokens.values()) if (t.expires_at > now) inUse.add(t.client_id);
  for (const c of authorizationCodes.values()) if (c.expires_at > now) inUse.add(c.client_id);
  return inUse;
};

// Every MCP route authenticates through this one function, so the three verbs cannot drift apart.
const authenticate = (req: express.Request): store.AccessToken | undefined =>
  store.validateBearerToken(req.headers['authorization'], accessTokens);


// Handle POST requests for client-to-server communication
const handleMcpRequest = async (req: express.Request, res: express.Response) => {
  const handleUnauthorized = () => {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Unauthorized: No valid authentication token provided',
      },
      id: null,
    });
  };

  if (!authenticate(req)) {
    handleUnauthorized();
    return;
  }

  // Check for existing session ID
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const existingTransport = typeof sessionId === 'string' ? transports.get(sessionId) : undefined;
  let transport: StreamableHTTPServerTransport;

  if (existingTransport) {
    // Reuse existing transport
    transport = existingTransport;
  }
  else if (!sessionId && isInitializeRequest(req.body)) {
    // New initialization request
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => {
        // Store the transport by session ID
        transports.set(sessionId, transport);
      },
      // DNS rebinding protection — allow the configured domain host (hostname + port).
      // The SDK compares against the raw Host header, which always includes the port for
      // non-default ports, so `.hostname` ('localhost') would never match 'localhost:3000'.
      enableDnsRebindingProtection: true,
      allowedHosts: [new URL(mcpDomain).host],
    });

    // Clean up transport when closed
    transport.onclose = () => {
      if (transport.sessionId) {
        transports.delete(transport.sessionId);
      }
    };

    const mcpServer = await registerMcpServer({
      reportStore,
      mcpDomain,
      downloadAuthMode: reportDownloadAuthMode,
    }); // Register the MCP server
    await mcpServer.connect(transport); // Connect the MCP server to the transport

  }
  else {
    // Invalid request
    res.status(400).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Bad Request: No valid session ID provided',
      },
      id: null,
    });
    return;
  }

  // Handle the request
  await transport.handleRequest(req, res, req.body);
}

app.post('/mcp', handleMcpRequest);

// Reusable handler for GET and DELETE requests
const handleSessionRequest = async (req: express.Request, res: express.Response) => {
  // Validate bearer token (same as POST /mcp)
  if (!authenticate(req)) {
    res.status(401).json({ error: 'Unauthorized: No valid authentication token provided' });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const transport = typeof sessionId === 'string' ? transports.get(sessionId) : undefined;
  if (!transport) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }

  await transport.handleRequest(req, res);
};

// Handle GET requests for server-to-client notifications via SSE
app.get('/mcp', handleSessionRequest);

// Handle DELETE requests for session termination
app.delete('/mcp', handleSessionRequest);

const handleOAuthProtectedResource = (req: express.Request, res: express.Response) => {
  res.status(200).json({
    resource: `${mcpDomain}/mcp`,
    authorization_servers: [`${mcpDomain}`],
    bearer_methods_supported: ['header'],
    scopes_supported: ['email']
  });
}

app.get('/.well-known/oauth-protected-resource', handleOAuthProtectedResource);
app.get('/.well-known/oauth-protected-resource/mcp', handleOAuthProtectedResource);

const handleOAuthAuthorizationServer = (req: express.Request, res: express.Response) => {
  res.status(200).json(
    {
      issuer: mcpDomain,
      authorization_endpoint: `${mcpDomain}/authorize`,
      token_endpoint: `${mcpDomain}/token`,
      registration_endpoint: `${mcpDomain}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      code_challenge_methods_supported: ['S256']
    }
  );
}

// Handle OAuth Authorization Server
app.get('/.well-known/oauth-authorization-server', handleOAuthAuthorizationServer);

// Opt-in, unauthenticated health endpoint for uptime monitors / support tooling
// (#25). Disabled by default; set STATUS_ENDPOINT_PUBLIC=1 to expose it. Returns
// the server's self-report (agent ping, Tally reachability, edition, build).
// 200 when healthy, 503 when Tally is unreachable so monitors read green/red.
app.get('/status', async (_req: express.Request, res: express.Response) => {
  if (!isStatusEndpointEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    const report = await getHttpStatusReport();
    res.status(report.ok ? 200 : 503).json(report);
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});


app.post('/register', authRateLimiter, (req, res) => {
  // Dynamic client registration (RFC 7591). Claude and VS Code register themselves without any
  // credential, so registration is open by default and is NOT what protects the server: the gate is
  // PASSWORD on /authorize, plus the redirect-URI policy below, which decides where an authorization
  // code can ever be sent. Set REQUIRE_ADMIN_SECRET_FOR_REGISTRATION=true to accept only requests
  // carrying `Authorization: Bearer <ADMIN_SECRET>` (clients must then be registered by hand).
  const presentsSecret = typeof req.headers['authorization'] === 'string' && adminSecret !== '';
  if (presentsSecret) {
    const wait = adminSecretBackoff.retryAfterMs();
    if (wait > 0) return tooManyAttempts(res, wait);
  }
  const gate = store.checkRegistrationAuth(req.headers['authorization'], adminSecret, registrationRequiresSecret);
  if (presentsSecret) {
    if (gate.ok) adminSecretBackoff.recordSuccess();
    else adminSecretBackoff.recordFailure();
  }
  if (!gate.ok) {
    return res.status(gate.status).json({ error: gate.error });
  }

  const registration = store.parseRegistration(req.body, redirectSchemes);
  if ('error' in registration) {
    return res.status(400).json(registration);
  }

  // Keep the registry bounded: drop idle clients (older ones first, see makeRoomForClient) before refusing.
  const before = registeredClients.size;
  if (!store.makeRoomForClient(registeredClients, maxClients, clientsInUse())) {
    console.error(`[register] refused: ${registeredClients.size} registered clients are all in use (OAUTH_MAX_CLIENTS=${maxClients})`);
    return res.status(503).header('Retry-After', '3600').json({
      error: 'temporarily_unavailable',
      error_description: 'Too many registered clients'
    });
  }
  if (registeredClients.size < before) {
    console.log(`[register] evicted ${before - registeredClients.size} idle client(s) to stay within OAUTH_MAX_CLIENTS=${maxClients}`);
  }

  const clientId = generateSecureToken(16);
  const { client_name: clientName, redirect_uris: redirectUris, token_endpoint_auth_method: authMethod } = registration;
  // A public client is issued no secret; everyone else must present theirs at /token.
  const clientSecret = authMethod === 'none' ? '' : generateSecureToken(32);

  registeredClients.set(clientId, {
    client_id: clientId,
    client_name: clientName,
    client_secret: clientSecret,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    registered_at: Date.now()
  });
  saveClients();

  console.log(`[register] New client registered: ${clientId} (${JSON.stringify(clientName)}, ${authMethod})`);
  res.status(200).json({
    client_id: clientId,
    client_name: clientName,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod
  });
});

app.post('/authorize', authRateLimiter, (req, res) => {
  const body = (typeof req.body === 'object' && req.body !== null) ? req.body : {};
  const password = body['password'];

  if (typeof body['client_id'] !== 'string' || !body['client_id'] || typeof password !== 'string' || !password) {
    console.log(`[authorize] Missing client_id or password. client_id=${body['client_id'] ? 'present' : 'missing'}, password=${password ? 'present' : 'missing'}`);
    return res.status(400).json({ error: 'Missing client_id or password' });
  }

  // The page that posts here was only served after these same checks passed, but this endpoint is
  // reachable directly: a code is only ever minted for a registered client, bound to one of ITS
  // redirect URIs, with an S256 challenge. Checked before the password so a malformed request
  // learns nothing about it.
  const params = store.validateAuthorizeParams({
    client_id: body['client_id'],
    redirect_uri: body['redirect_uri'],
    code_challenge: body['code_challenge'],
    code_challenge_method: body['code_challenge_method'],
  }, registeredClients);
  if ('error' in params) {
    console.log(`[authorize] rejected: ${params.error_description}`);
    return res.status(400).json(params);
  }

  // Global backoff: while a lockout window is open the password is not evaluated at all, whatever
  // address the request claims to come from.
  const wait = passwordBackoff.retryAfterMs();
  if (wait > 0) {
    console.log(`[authorize] refused: failed-attempt backoff active (${Math.ceil(wait / 1000)}s)`);
    return tooManyAttempts(res, wait);
  }

  // Validate client credentials
  let isValidated = safeCompare(password, authPassword);
  if (isValidated) passwordBackoff.recordSuccess();
  else passwordBackoff.recordFailure();
  console.log(`[authorize] client_id=${params.client.client_id}, password_match=${isValidated}`);

  if (isValidated) {
    // Generate authorization code
    const code = generateSecureToken(32);

    authorizationCodes.set(code, {
      code,
      client_id: params.client.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      code_challenge_method: 'S256',
      expires_at: Date.now() + parseIntEnv(process.env.AUTH_CODE_EXPIRY_MS, 600000) // default 10 minutes
    });
    res.status(200).json({ status: isValidated, code });

  }
  else {
    res.status(401).json({ status: isValidated, code: undefined });
  }

});

app.get('/authorize', async (req, res) => {
  const responseType = req.query.response_type;
  const state = req.query.state;

  // Validate required parameters
  if (!req.query.client_id || !req.query.redirect_uri || !req.query.code_challenge || !responseType || !state) {
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'Missing required parameters'
    });
  }

  if (responseType !== 'code') {
    return res.status(400).json({
      error: 'unsupported_response_type',
      error_description: 'Only "code" response type is supported'
    });
  }

  const params = store.validateAuthorizeParams({
    client_id: req.query.client_id,
    redirect_uri: req.query.redirect_uri,
    code_challenge: req.query.code_challenge,
    code_challenge_method: req.query.code_challenge_method,
  }, registeredClients);
  // The client id comes straight from the query string: log it as a bounded JSON string so a line
  // break or control character in it cannot forge a log entry.
  const loggedClientId = typeof req.query.client_id === 'string' ? JSON.stringify(req.query.client_id.slice(0, 80)) : '(invalid)';
  console.log(`[authorize GET] client_id=${loggedClientId}, ok=${!('error' in params)}`);
  if ('error' in params) {
    return res.status(400).json(params);
  }

  // Tell the person what they are approving: who is asking (self-reported at registration) and,
  // more importantly, where the sign-in will be sent. Both are HTML-escaped into text positions.
  let page: string;
  try {
    page = fs.readFileSync(path.join(__dirname, 'authorize.html'), 'utf-8');
  } catch {
    return res.status(500).json({ error: 'server_error', error_description: 'Authorization page is unavailable' });
  }
  page = page
    .replace(/%%CLIENT_NAME%%/g, () => store.escapeHtml(params.client.client_name))
    .replace(/%%REDIRECT_TARGET%%/g, () => store.escapeHtml(store.describeRedirectTarget(params.redirect_uri)));
  res.status(200).header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-store').send(page);
});

app.post('/token', authRateLimiter, (req, res) => {

  const grantType = req.body['grant_type'];
  const code = req.body['code'];
  const redirectUri = req.body['redirect_uri'];
  const codeVerifier = req.body['code_verifier'];

  // Client authentication: secret in the body, or in a Basic header (see parseClientCredentials).
  const credentials = store.parseClientCredentials(req.body, req.headers['authorization']);
  if ('error' in credentials) {
    return res.status(401).json({
      error: 'invalid_client',
      error_description: credentials.error
    });
  }
  const clientId = credentials.clientId;

  const registeredClient = store.findClient(clientId, registeredClients);
  if (!registeredClient) {
    return res.status(401).json({
      error: 'invalid_client',
      error_description: 'Unknown client'
    });
  }
  // A confidential client must present its secret; a public one (registered with
  // token_endpoint_auth_method "none") has none and relies on PKCE.
  if (!store.authenticateClient(registeredClient, credentials.clientSecret)) {
    return res.status(401).json({
      error: 'invalid_client',
      error_description: 'Invalid client secret'
    });
  }

  // Refresh-token grant: mint a fresh access token from a valid, unexpired refresh token so the
  // client renews silently without re-auth. Rotates the refresh token (one-time use) for security.
  if (grantType === 'refresh_token') {
    const providedRefresh = req.body['refresh_token'];
    const stored = store.findRefreshToken(providedRefresh, refreshTokens);
    if (!stored || stored.client_id !== clientId) {
      return res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Invalid or expired refresh token'
      });
    }
    refreshTokens.delete(stored.token); // rotate
    const newAccess = generateSecureToken(32);
    const newRefresh = generateSecureToken(32);
    const expiresIn = parseIntEnv(process.env.ACCESS_TOKEN_EXPIRY_SEC, 3600);
    const refreshExpiresIn = parseIntEnv(process.env.REFRESH_TOKEN_EXPIRY_SEC, 2592000); // default 30 days
    accessTokens.set(newAccess, { token: newAccess, client_id: clientId, expires_at: Date.now() + expiresIn * 1000 });
    refreshTokens.set(newRefresh, { token: newRefresh, client_id: clientId, expires_at: Date.now() + refreshExpiresIn * 1000 });
    saveTokens();
    return res.json({
      access_token: newAccess,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: newRefresh
    });
  }

  // Validate grant type
  if (grantType !== 'authorization_code') {
    return res.status(400).json({
      error: 'unsupported_grant_type',
      error_description: 'Supported grant types: authorization_code, refresh_token'
    });
  }

  // Validate required parameters
  if (!code || !redirectUri || !clientId || !codeVerifier) {
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'Missing required parameters'
    });
  }

  // Validate authorization code
  const authCode = store.findAuthorizationCode(code, authorizationCodes);
  if (!authCode) {
    return res.status(400).json({
      error: 'invalid_grant',
      error_description: 'Invalid or expired authorization code'
    });
  }

  // Check expiration
  if (authCode.expires_at < Date.now()) {
    authorizationCodes.delete(authCode.code);
    return res.status(400).json({
      error: 'invalid_grant',
      error_description: 'Authorization code expired'
    });
  }

  // Validate client and redirect URI match
  if (authCode.client_id !== clientId || authCode.redirect_uri !== redirectUri) {
    return res.status(400).json({
      error: 'invalid_grant',
      error_description: 'Authorization code mismatch'
    });
  }

  // Verify PKCE
  if (!verifyPKCE(codeVerifier, authCode.code_challenge, authCode.code_challenge_method)) {
    return res.status(400).json({
      error: 'invalid_grant',
      error_description: 'Invalid code verifier'
    });
  }

  // Delete the used authorization code
  authorizationCodes.delete(authCode.code);

  // Generate an access token + a long-lived refresh token so the client can renew silently, and
  // persist both so a server restart / redeploy doesn't drop the session.
  const accessToken = generateSecureToken(32);
  const refreshToken = generateSecureToken(32);
  const expiresIn = parseIntEnv(process.env.ACCESS_TOKEN_EXPIRY_SEC, 3600); // default 1 hour
  const refreshExpiresIn = parseIntEnv(process.env.REFRESH_TOKEN_EXPIRY_SEC, 2592000); // default 30 days

  accessTokens.set(accessToken, {
    token: accessToken,
    client_id: clientId,
    expires_at: Date.now() + (expiresIn * 1000)
  });
  refreshTokens.set(refreshToken, {
    token: refreshToken,
    client_id: clientId,
    expires_at: Date.now() + (refreshExpiresIn * 1000)
  });
  saveTokens();

  res.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    refresh_token: refreshToken
  });
});

// ---- Generated Excel Report Downloads (/reports/auth, /reports/:reportId) -----------------------
const safeReportNextPath = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^\/reports\/[A-Za-z0-9_-]{8,64}$/.test(trimmed) ? trimmed : null;
};

const renderReportPageShell = (pageTitle: string, bodyHtml: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${store.escapeHtml(pageTitle)}</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 440px; margin: 60px auto; padding: 20px; background: #f5f7fa; color: #1e293b; }
    .card { background: #fff; padding: 28px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.08); }
    h1 { font-size: 20px; margin: 0 0 12px 0; color: #1f4e79; }
    p { font-size: 14px; color: #475569; line-height: 1.5; }
    label { display: block; margin: 16px 0 6px; font-weight: bold; font-size: 13px; }
    input[type="password"] { width: 100%; padding: 10px; border: 1px solid #cbd5e1; border-radius: 4px; box-sizing: border-box; font-size: 14px; }
    button { width: 100%; margin-top: 16px; padding: 11px; background: #1f4e79; color: #fff; border: 0; border-radius: 4px; font-size: 15px; cursor: pointer; }
    button:hover { background: #163a5c; }
    .err { margin-top: 12px; color: #b91c1c; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">${bodyHtml}</div>
</body>
</html>`;

const renderReportAuthHtml = (nextPath: string, errorMsg?: string): string => renderReportPageShell(
  'Download Tally Excel Report',
  `
    <h1>Authenticate Report Download</h1>
    <p>Enter the server password to download your generated Tally Excel report.</p>
    <form method="POST" action="/reports/auth">
      <input type="hidden" name="next" value="${store.escapeHtml(nextPath)}">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" required autocomplete="current-password">
      <button type="submit">Verify &amp; Download</button>
    </form>
    ${errorMsg ? `<div class="err">${store.escapeHtml(errorMsg)}</div>` : ''}`,
);

const renderReportStatusHtml = (heading: string, message: string): string => renderReportPageShell(
  heading,
  `
    <h1>${store.escapeHtml(heading)}</h1>
    <p>${store.escapeHtml(message)}</p>`,
);

const setPrivateNoCacheHeaders = (res: express.Response): express.Response =>
  res
    .header('Cache-Control', 'no-store, private')
    .header('Referrer-Policy', 'no-referrer')
    .header('X-Robots-Tag', 'noindex, nofollow');

app.get('/reports/auth', (req, res) => {
  const nextPath = safeReportNextPath(req.query.next);
  if (!nextPath) {
    return setPrivateNoCacheHeaders(res.status(400)).send('Invalid report download destination.');
  }
  return setPrivateNoCacheHeaders(res.status(200))
    .header('Content-Type', 'text/html; charset=utf-8')
    .send(renderReportAuthHtml(nextPath));
});

app.post('/reports/auth', authRateLimiter, (req, res) => {
  const body = (typeof req.body === 'object' && req.body !== null) ? req.body : {};
  const nextPath = safeReportNextPath(body['next']);
  if (!nextPath) {
    return setPrivateNoCacheHeaders(res.status(400)).send('Invalid report download destination.');
  }
  const wait = passwordBackoff.retryAfterMs();
  if (wait > 0) {
    const seconds = Math.max(1, Math.ceil(wait / 1000));
    return setPrivateNoCacheHeaders(res.status(429))
      .header('Retry-After', String(seconds))
      .header('Content-Type', 'text/html; charset=utf-8')
      .send(renderReportAuthHtml(nextPath, `Too many failed attempts. Wait ${seconds}s and retry.`));
  }
  const password = body['password'];
  const ok = safeCompare(password, authPassword);
  if (ok) passwordBackoff.recordSuccess();
  else passwordBackoff.recordFailure();

  if (!ok) {
    return setPrivateNoCacheHeaders(res.status(401))
      .header('Content-Type', 'text/html; charset=utf-8')
      .send(renderReportAuthHtml(nextPath, 'Invalid password. Please try again.'));
  }

  const cookieVal = reportStore.createSessionCookieValue(60 * 60 * 1000);
  const secureFlag = mcpDomain.toLowerCase().startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `tally_report_auth=${encodeURIComponent(cookieVal)}; HttpOnly; SameSite=Lax; Path=/reports; Max-Age=3600${secureFlag}`);
  setPrivateNoCacheHeaders(res);
  return res.redirect(303, nextPath);
});

app.get('/reports/:reportId', reportDownloadRateLimiter, (req, res) => {
  const accept = req.headers['accept'] || '';
  const wantsJson = Boolean(req.headers['authorization']) || accept.includes('application/json');
  const wantsHtmlBrowser = !wantsJson && accept.includes('text/html');

  const reportId = req.params.reportId;
  if (typeof reportId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(reportId)) {
    if (wantsHtmlBrowser) {
      return setPrivateNoCacheHeaders(res.status(400))
        .header('Content-Type', 'text/html; charset=utf-8')
        .send(renderReportStatusHtml('Invalid Report Link', 'This report link is malformed. Please ask your assistant to generate the report again.'));
    }
    return setPrivateNoCacheHeaders(res.status(400)).json({ error: 'Invalid report ID' });
  }

  const hasBearer = Boolean(authenticate(req));
  let authorized = hasBearer;
  if (!authorized && reportDownloadAuthMode === 'signed-token') {
    authorized = reportStore.verifySignedToken(reportId, req.query.token);
  }
  if (!authorized && reportDownloadAuthMode === 'session-or-password') {
    const cookieVal = parseCookieHeader(req.headers['cookie'], 'tally_report_auth');
    authorized = reportStore.verifySessionCookieValue(cookieVal);
  }

  if (!authorized) {
    if (reportDownloadAuthMode === 'signed-token' || wantsJson) {
      if (reportDownloadAuthMode === 'signed-token' && wantsHtmlBrowser) {
        return setPrivateNoCacheHeaders(res.status(401))
          .header('Content-Type', 'text/html; charset=utf-8')
          .send(renderReportStatusHtml(
            'Download Link Expired or Unauthorized',
            'This report link has expired, is invalid, or the server restarted. Please ask your assistant to regenerate the Excel report.',
          ));
      }
      return setPrivateNoCacheHeaders(res.status(401)).json({ error: 'Unauthorized: Valid authentication required to download report' });
    }
    setPrivateNoCacheHeaders(res);
    return res.redirect(303, `/reports/auth?next=${encodeURIComponent(`/reports/${reportId}`)}`);
  }

  const record = reportStore.get(reportId);
  if (!record) {
    if (wantsHtmlBrowser) {
      return setPrivateNoCacheHeaders(res.status(404))
        .header('Content-Type', 'text/html; charset=utf-8')
        .send(renderReportStatusHtml(
          'Report Not Found or Expired',
          'This Excel report has expired or is no longer available in memory. Please ask your assistant to regenerate it.',
        ));
    }
    return setPrivateNoCacheHeaders(res.status(404)).json({
      error: 'Report not found or expired. Please regenerate the Excel report.',
    });
  }

  console.log(`[reports] download reportId=${record.id} type=${record.reportType} bytes=${record.sizeBytes}`);
  return setPrivateNoCacheHeaders(res.status(200))
    .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .header('Content-Disposition', `attachment; filename="${record.fileName}"`)
    .header('Content-Length', String(record.sizeBytes))
    .header('X-Content-Type-Options', 'nosniff')
    .send(record.buffer);
});

// Final error handler — prevent Express from leaking local filesystem stack traces to HTTP callers.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    return next(err);
  }
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : (typeof (err as { statusCode?: unknown })?.statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : 500);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: 'Invalid request' });
  }
  console.error('[http] Unhandled server error:', err instanceof Error ? err.message : String(err));
  return res.status(500).json({ error: 'Internal server error' });
});

const close = () => {
  clearInterval(cleanupTimer);
  for (const transport of transports.values()) {
    try { void transport.close(); } catch {}
  }
};

return { app, reportStore, close };
}
