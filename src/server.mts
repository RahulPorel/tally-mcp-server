import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { createHttpApp } from './http-app.mjs';
import { parseAuthMode, parseMcpProfile, type CompanyAuthorizer } from './auth/context.mjs';
import { EntraBrowserAuth } from './auth/entra-browser.mjs';
import { EntraJwtVerifier } from './auth/entra.mjs';
import { EntraOboClient, resolveApiResourceScopes } from './auth/entra-obo.mjs';
import { loadAccessPolicyFile } from './auth/policy.mjs';
import { stateRoot } from './state-dir.mjs';
import { AzureOpenAiClient } from './teams/azure-openai.mjs';
import { BotFrameworkAuth } from './teams/bot-auth.mjs';
import { BotFrameworkClient } from './teams/token-client.mjs';
import { parseIntEnv } from './utility.mjs';

// Load .env from STATE_ROOT (TALLY_MCP_STATE_DIR / CLAUDALLY_STATE_DIR, defaulting to the install
// root next to dist/) by ABSOLUTE path, independent of cwd.
const STATE_ROOT = stateRoot();
dotenv.config({ path: path.join(STATE_ROOT, '.env'), override: true, quiet: true });

const mcpPort = parseIntEnv(process.env.PORT, 3000);
const mcpDomain = process.env.MCP_DOMAIN || 'http://localhost:3000';
const __dirname = import.meta.dirname;

// Cleanup old rotated log files on startup — keep only the 10 most recent
try {
  const logsDir = path.join(STATE_ROOT, 'logs');
  if (fs.existsSync(logsDir)) {
    const logFiles = fs.readdirSync(logsDir)
      .filter(f => /^service-\d{8}T\d{6}\.\d+\.log$/.test(f))
      .sort()
      .reverse();
    const maxKeep = parseIntEnv(process.env.LOG_RETAIN_COUNT, 10);
    for (const f of logFiles.slice(maxKeep)) {
      fs.unlinkSync(path.join(logsDir, f));
    }
    if (logFiles.length > maxKeep) {
      console.log(`[startup] Cleaned up ${logFiles.length - maxKeep} old log files`);
    }
  }
} catch {}

let authMode;
let mcpProfile;
try {
  authMode = parseAuthMode(process.env.AUTH_MODE);
  mcpProfile = process.env.MCP_PROFILE
    ? parseMcpProfile(process.env.MCP_PROFILE)
    : (authMode === 'entra-jwt' ? 'review-readonly' : 'full');
} catch (err) {
  console.error(`[security] FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

let authPassword = process.env.PASSWORD || '';
let entraVerifier: EntraJwtVerifier | undefined;
let entraBrowserAuth: EntraBrowserAuth | undefined;
let accessPolicy: CompanyAuthorizer | undefined;
let teamsBotConfig: {
  botAuth: BotFrameworkAuth;
  tokenClient: BotFrameworkClient;
  entraObo: EntraOboClient;
  llmClient: AzureOpenAiClient;
} | undefined;

const enableTeamsBot = /^(1|true)$/i.test((process.env.ENABLE_TEAMS_BOT || '').trim());
if (enableTeamsBot && authMode !== 'entra-jwt') {
  console.error('[security] FATAL: ENABLE_TEAMS_BOT=true requires AUTH_MODE=entra-jwt.');
  process.exit(1);
}

if (authMode === 'entra-jwt') {
  const tenantId = (process.env.ENTRA_TENANT_ID || '').trim();
  const audience = (process.env.ENTRA_AUDIENCE || '').trim();
  const policyPath = (process.env.AUTH_POLICY_PATH || '').trim();
  const requiredScopes = (process.env.ENTRA_REQUIRED_SCOPE || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (!tenantId || !audience || !policyPath) {
    console.error('[security] FATAL: AUTH_MODE=entra-jwt requires ENTRA_TENANT_ID, ENTRA_AUDIENCE, and AUTH_POLICY_PATH.');
    process.exit(1);
  }
  const browserClientId = (process.env.ENTRA_CLIENT_ID || '').trim();
  const browserClientSecret = (process.env.ENTRA_CLIENT_SECRET || '').trim();
  if (Boolean(browserClientId) !== Boolean(browserClientSecret)) {
    console.error('[security] FATAL: Browser report sign-in requires both ENTRA_CLIENT_ID and ENTRA_CLIENT_SECRET (or omit both).');
    process.exit(1);
  }
  try {
    entraVerifier = new EntraJwtVerifier({
      tenantId,
      audience,
      requiredScopes,
      issuer: process.env.ENTRA_ISSUER || undefined,
      jwksUri: process.env.ENTRA_JWKS_URI || undefined,
    });
    accessPolicy = loadAccessPolicyFile(policyPath);
    if (browserClientId && browserClientSecret) {
      const resourceScopes = resolveApiResourceScopes(audience, requiredScopes, browserClientId);
      const browserScopes = ['openid', 'profile', ...resourceScopes];
      const redirectUri = (process.env.ENTRA_REPORT_REDIRECT_URI || `${mcpDomain.replace(/\/+$/, '')}/reports/auth/callback`).trim();
      entraBrowserAuth = new EntraBrowserAuth({
        tenantId,
        clientId: browserClientId,
        clientSecret: browserClientSecret,
        redirectUri,
        scopes: browserScopes,
        verifier: entraVerifier,
      });
    }

    if (enableTeamsBot) {
      const botAppId = (process.env.TEAMS_BOT_APP_ID || '').trim();
      const botAppSecret = (process.env.TEAMS_BOT_APP_SECRET || '').trim();
      const oauthConnectionName = (process.env.TEAMS_BOT_OAUTH_CONNECTION_NAME || 'Matrix3DTeamsSSO').trim();
      const tokenExchangeUri = (process.env.TEAMS_BOT_TOKEN_EXCHANGE_URI || (botAppId ? `api://botid-${botAppId}` : '')).trim();
      const azureEndpoint = (process.env.AZURE_OPENAI_ENDPOINT || '').trim();
      const azureDeployment = (process.env.AZURE_OPENAI_DEPLOYMENT || '').trim();
      const azureApiVersion = (process.env.AZURE_OPENAI_API_VERSION || '2024-10-21').trim();
      const azureApiKey = (process.env.AZURE_OPENAI_API_KEY || '').trim();

      if (!botAppId || !botAppSecret || !azureEndpoint || !azureDeployment || !azureApiKey) {
        console.error(
          '[security] FATAL: ENABLE_TEAMS_BOT=true requires TEAMS_BOT_APP_ID, TEAMS_BOT_APP_SECRET, '
          + 'AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_DEPLOYMENT, and AZURE_OPENAI_API_KEY.',
        );
        process.exit(1);
      }

      const targetScopes = resolveApiResourceScopes(audience, requiredScopes, browserClientId || botAppId);
      const ssoVerifier = new EntraJwtVerifier({
        tenantId,
        audience: [tokenExchangeUri, botAppId],
        requiredScopes: ['access_as_user'],
        issuer: process.env.ENTRA_ISSUER || undefined,
        jwksUri: process.env.ENTRA_JWKS_URI || undefined,
      });
      const entraObo = new EntraOboClient({
        tenantId,
        clientId: botAppId,
        clientSecret: botAppSecret,
        targetScopes,
        ssoVerifier,
      });
      const botAuth = new BotFrameworkAuth({
        tenantId,
        botAppId,
        openIdMetadataUrl: process.env.TEAMS_BOT_OPENID_METADATA_URL || undefined,
        entraJwksUri: process.env.ENTRA_JWKS_URI || undefined,
      });
      const tokenClient = new BotFrameworkClient({
        tenantId,
        botAppId,
        botAppSecret,
        oauthConnectionName,
        tokenExchangeUri,
      });
      const llmClient = new AzureOpenAiClient({
        endpoint: azureEndpoint,
        deployment: azureDeployment,
        apiVersion: azureApiVersion,
        apiKey: azureApiKey,
      });
      teamsBotConfig = { botAuth, tokenClient, entraObo, llmClient };
    }
  } catch (err) {
    console.error(`[security] FATAL: Invalid Entra configuration — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else {
  if (!authPassword) {
    const envPath = path.join(STATE_ROOT, '.env');
    console.error(`[security] FATAL: PASSWORD is not set. Expected it in ${envPath} (or the service environment). ` +
      `The server cannot start without it. If running as the TallyMCP service, re-run the setup wizard to rewrite .env.`);
    process.exit(1);
  }
  const optionalPolicy = (process.env.AUTH_POLICY_PATH || '').trim();
  if (optionalPolicy) {
    try {
      accessPolicy = loadAccessPolicyFile(optionalPolicy);
    } catch (err) {
      console.error(`[security] FATAL: Invalid AUTH_POLICY_PATH — ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
}

const prmScopes = (process.env.ENTRA_PRM_SCOPES || '')
  .split(/[,\s]+/)
  .map(s => s.trim())
  .filter(Boolean);

// The Express app (MCP transport + OAuth/Entra auth endpoints) lives in http-app.mts.
const { app } = createHttpApp({
  password: authPassword,
  authMode,
  mcpProfile,
  entraVerifier,
  entraBrowserAuth,
  accessPolicy,
  prmScopes,
  teamsBot: teamsBotConfig,
  adminSecret: process.env.ADMIN_SECRET || '',
  mcpDomain,
  stateDir: STATE_ROOT,
  corsOrigins: process.env.CORS_ORIGINS,
  requireAdminSecretForRegistration: /^(1|true)$/i.test((process.env.REQUIRE_ADMIN_SECRET_FOR_REGISTRATION || '').trim()),
  redirectSchemes: process.env.OAUTH_REDIRECT_SCHEMES,
  trustProxy: process.env.TRUST_PROXY,
  authBackoff: {
    freeAttempts: parseIntEnv(process.env.AUTH_BACKOFF_FREE_ATTEMPTS, 5),
    baseMs: parseIntEnv(process.env.AUTH_BACKOFF_BASE_MS, 1000),
    maxMs: parseIntEnv(process.env.AUTH_BACKOFF_MAX_MS, 60000),
  },
});

// Bind to 127.0.0.1 — use reverse proxy for external access
const bindHost = process.env.BIND_HOST || '127.0.0.1';
const httpServer = app.listen(mcpPort, bindHost, () => {
  // Required attribution under AGPL-3.0 § 7(b) (see NOTICE file) alongside Matrix3D modification notice (§ 5(a)).
  console.log('Matrix3D Tally MCP  -  Modified work based on Tally Prime MCP Server');
  console.log('A Jina Code Systems LLP project. Copyright (c) 2026 Jina Code Systems LLP. Licensed under AGPL-3.0-or-later.');
  console.log(`MCP Server started on ${bindHost}:${mcpPort}`);
});

// Make a bind failure loud in logs/service.log instead of an unhandled exception. Under NSSM the
// classic symptom (issue #23) is "service Running, port empty" — often a stale node.exe still
// holding the port after a hung stop. Name the cause so the log is actionable.
httpServer.on('error', (err: NodeJS.ErrnoException) => {
  const detail = err.code === 'EADDRINUSE'
    ? `${bindHost}:${mcpPort} is already in use — a stale node.exe is likely still holding the port. Stop it (taskkill /F /IM node.exe) and restart the service.`
    : `${err.code || ''} ${err.message}`.trim();
  console.error(`[startup] FATAL: could not bind ${bindHost}:${mcpPort} — ${detail}`);
  process.exit(1);
});

// Graceful shutdown — without this, NSSM/systemd hang in StopPending until force-killed.
// On Windows, NSSM stops the service by sending a console Ctrl-C (delivered to Node as SIGINT) and
// can escalate to Ctrl-Break (SIGBREAK); SIGTERM is not a real Windows signal but is handled for
// systemd parity. MCP streamable-HTTP connections are long-lived, so httpServer.close() alone can
// wait indefinitely for them to drain — closeAllConnections() drops them immediately so close()
// resolves in well under a second, and a bounded force-exit guarantees Stop-Service returns even if
// something wedges. Re-entrancy guard: NSSM may deliver more than one stop signal.
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] received ${signal}, closing server`);
  const force = setTimeout(() => { console.error('[shutdown] forced exit after 5s'); process.exit(0); }, 5000);
  force.unref();
  httpServer.close(() => { clearTimeout(force); process.exit(0); });
  // Drop keep-alive / long-lived MCP connections so the close() callback can fire promptly.
  httpServer.closeAllConnections?.();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGBREAK', () => shutdown('SIGBREAK'));
