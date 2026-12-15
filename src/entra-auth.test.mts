import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EntraJwtVerifier } from './auth/entra.mjs';
import { AccessPolicy, parseAccessPolicy, REVIEW_READONLY_TOOLS } from './auth/policy.mjs';
import { createHttpApp, type HttpAppOptions } from './http-app.mjs';
import { readXlsx } from './spreadsheet.mjs';
import { startFakeTally } from './testkit-fake-tally.mjs';

const TENANT_ID = '11111111-2222-3333-4444-555555555555';
const AUDIENCE = 'api://tally-mcp-test';
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const JWKS_URI = `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`;

interface SigningKey {
  kid: string;
  privateKey: crypto.KeyObject;
  jwk: Record<string, unknown>;
}

function makeRsaKey(kid: string): SigningKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return {
    kid,
    privateKey,
    jwk: { ...jwk, kid, use: 'sig', alg: 'RS256' },
  };
}

function signJwt(
  claims: Record<string, unknown>,
  key: SigningKey,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { typ: 'JWT', alg: 'RS256', kid: key.kid, ...headerOverrides };
  const h = Buffer.from(JSON.stringify(header), 'utf-8').toString('base64url');
  const p = Buffer.from(JSON.stringify(claims), 'utf-8').toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf-8'), key.privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeBaseClaims(nowSec: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    tid: TENANT_ID,
    aud: AUDIENCE,
    oid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    azp: 'copilot-studio-client',
    scp: 'mcp.access',
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 3600,
    ...overrides,
  };
}

async function parseMcpRpcResponse(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') ?? '';
  const body = await res.text();
  if (ct.includes('text/event-stream')) {
    const events: any[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        const data = rawLine.slice(5).trim();
        if (data && data !== '[DONE]') {
          events.push(JSON.parse(data));
        }
      }
    }
    assert.ok(events.length > 0, `Expected SSE data event in response body: ${body}`);
    return events[events.length - 1];
  }
  return JSON.parse(body);
}

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

const INITIALIZE_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'entra-test-client', version: '1.0.0' },
  },
};

test('EntraJwtVerifier validates RS256 signatures, single-tenant claims, scopes, and JWKS rotation', async () => {
  const key1 = makeRsaKey('kid-1');
  const key2 = makeRsaKey('kid-2');
  let nowMs = 1_700_000_000_000;
  let activeKeys: Record<string, unknown>[] = [key1.jwk];
  let fetchCount = 0;

  const verifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: AUDIENCE,
    requiredScopes: ['mcp.access'],
    jwksRefreshCooldownMs: 1_000,
    nowMs: () => nowMs,
    fetchImpl: async (url) => {
      assert.equal(String(url), JWKS_URI);
      fetchCount++;
      return new Response(JSON.stringify({ keys: activeKeys }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  // Reject multi-tenant aliases at construction time.
  for (const badTenant of ['common', 'organizations', 'consumers', 'bad']) {
    assert.throws(() => new EntraJwtVerifier({ tenantId: badTenant, audience: AUDIENCE }));
  }

  const nowSec = Math.floor(nowMs / 1000);
  const validJwt = signJwt(makeBaseClaims(nowSec, { roles: ['Tally.Reader'], groups: ['grp-fin'] }), key1);
  const ok = await verifier.verifyBearerHeader(`Bearer ${validJwt}`);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.principal.authType, 'entra-jwt');
    assert.equal(ok.principal.tenantId, TENANT_ID);
    assert.equal(ok.principal.objectId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    assert.equal(ok.principal.clientId, 'copilot-studio-client');
    assert.deepEqual(ok.principal.scopes, ['mcp.access']);
    assert.deepEqual(ok.principal.roles, ['Tally.Reader']);
    assert.deepEqual(ok.principal.groups, ['grp-fin']);
  }
  assert.equal(fetchCount, 1);

  // Subsequent calls reuse cached JWKS without hitting network.
  assert.equal((await verifier.verifyToken(validJwt)).ok, true);
  assert.equal(fetchCount, 1);

  // Reject malformed bearer headers & non-RS256 headers.
  assert.equal((await verifier.verifyBearerHeader(undefined)).ok, false);
  assert.equal((await verifier.verifyBearerHeader('Basic abc')).ok, false);
  assert.equal((await verifier.verifyToken(signJwt(makeBaseClaims(nowSec), key1, { alg: 'none' }))).ok, false);
  assert.equal((await verifier.verifyToken(signJwt(makeBaseClaims(nowSec), key1, { alg: 'HS256' }))).ok, false);
  assert.equal((await verifier.verifyToken(signJwt(makeBaseClaims(nowSec), key1, { kid: '' }))).ok, false);

  // Reject tampered signature.
  const parts = validJwt.split('.');
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -4)}AAAA`;
  assert.equal((await verifier.verifyToken(tampered)).ok, false);

  // Reject claim mismatches.
  const invalidCases: Array<[string, Record<string, unknown>]> = [
    ['expired exp', makeBaseClaims(nowSec, { exp: nowSec - 120 })],
    ['missing exp', makeBaseClaims(nowSec, { exp: undefined })],
    ['future nbf', makeBaseClaims(nowSec, { nbf: nowSec + 120 })],
    ['wrong iss', makeBaseClaims(nowSec, { iss: 'https://login.microsoftonline.com/other/v2.0' })],
    ['wrong tid', makeBaseClaims(nowSec, { tid: '99999999-9999-9999-9999-999999999999' })],
    ['wrong aud', makeBaseClaims(nowSec, { aud: 'api://some-other-api' })],
    ['missing oid', makeBaseClaims(nowSec, { oid: '' })],
    ['missing scope', makeBaseClaims(nowSec, { scp: 'other.scope', roles: [] })],
  ];
  for (const [label, claims] of invalidCases) {
    const res = await verifier.verifyToken(signJwt(claims, key1));
    assert.equal(res.ok, false, `Expected failure for ${label}`);
  }

  // App-role token without delegated scp still passes if role matches requiredScopes.
  const roleOnly = await verifier.verifyToken(signJwt(makeBaseClaims(nowSec, { scp: undefined, roles: ['mcp.access'] }), key1));
  assert.equal(roleOnly.ok, true);

  // Unknown kid inside cooldown triggers failure without refetching during cooldown, then refreshes after cooldown.
  activeKeys = [key1.jwk, key2.jwk];
  const rotatedJwt = signJwt(makeBaseClaims(nowSec), key2);
  nowMs += 100; // within 1000ms cooldown
  const withinCooldown = await verifier.verifyToken(rotatedJwt);
  assert.equal(withinCooldown.ok, false);
  assert.equal(fetchCount, 1);

  nowMs += 1_500; // past cooldown
  const afterRotation = await verifier.verifyToken(rotatedJwt);
  assert.equal(afterRotation.ok, true);
  assert.equal(fetchCount, 2);
});

test('parseAccessPolicy and AccessPolicy enforce default-deny, union grants, and company normalization', () => {
  assert.throws(() => parseAccessPolicy(null));
  assert.throws(() => parseAccessPolicy({}));
  assert.throws(() => parseAccessPolicy({ users: { u1: { companies: 'bad' } } }));

  const policy = parseAccessPolicy({
    defaultCompanies: ['Shared Demo Co'],
    users: {
      'AAAA-1111': { companies: ['  Alpha   Co  '] },
    },
    roles: {
      'Finance.Beta': { companies: ['Beta Co'] },
    },
    groups: {
      'GRP-GAMMA': { companies: ['Gamma LLP'] },
    },
  });

  // Unauthenticated principal gets nothing.
  assert.equal(policy.isCompanyAllowed(undefined, 'Alpha Co'), false);
  assert.deepEqual(policy.allowedCompanyNames(undefined), []);

  const userA = {
    authType: 'entra-jwt' as const,
    tenantId: TENANT_ID,
    objectId: 'aaaa-1111',
    scopes: ['mcp.access'],
    roles: [],
    groups: ['grp-gamma'],
  };
  assert.equal(policy.isCompanyAllowed(userA, 'alpha co'), true);
  assert.equal(policy.isCompanyAllowed(userA, 'Gamma LLP'), true);
  assert.equal(policy.isCompanyAllowed(userA, 'Shared Demo Co'), true);
  assert.equal(policy.isCompanyAllowed(userA, 'Beta Co'), false);
  assert.deepEqual(
    policy.filterAllowedCompanies(userA, ['Alpha Co', 'Beta Co', 'Gamma LLP']),
    ['Alpha Co', 'Gamma LLP'],
  );

  // Wildcard policy grants all companies to authenticated principal.
  const adminPolicy = new AccessPolicy({ roles: { 'Tally.Admin': { companies: ['*'] } } });
  const admin = { ...userA, roles: ['Tally.Admin'] };
  assert.equal(adminPolicy.isCompanyAllowed(admin, 'Any Company'), true);
});

async function startEntraHttp(options: Partial<HttpAppOptions> & { entraVerifier: EntraJwtVerifier; accessPolicy: AccessPolicy }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-entra-'));
  let handler: http.RequestListener = (_req, res) => { res.statusCode = 503; res.end(); };
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const created = createHttpApp({
    authMode: 'entra-jwt',
    mcpProfile: 'review-readonly',
    mcpDomain: base,
    stateDir: dir,
    authRateLimitMax: 1000,
    ...options,
  });
  handler = created.app;
  return {
    base,
    dir,
    reportStore: created.reportStore,
    close: async () => {
      created.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('End-to-end entra-jwt + review-readonly enforces per-user session, company RBAC, DuckDB table, and Excel download isolation', async () => {
  const savedEnv = { ...process.env };
  const dirState = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-entra-env-'));
  process.env.CLAUDALLY_STATE_DIR = dirState;
  process.env.TALLY_DATA_PATH = dirState;
  process.env.READONLY_MODE = 'true';
  process.env.ENABLE_GUI_CONTROL = 'false';
  process.env.UPDATE_CHECK = 'false';

  const key1 = makeRsaKey('kid-e2e-1');
  const key2 = makeRsaKey('kid-e2e-2');
  let nowMs = Math.floor(Date.now());
  let jwksKeys: Record<string, unknown>[] = [key1.jwk];

  const fake = await startFakeTally((xml) => {
    if (xml.includes('MCPPingCollection')) return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>';
    if (xml.includes('$$LicenseInfo:IsEducationalMode')) return '<DATA><ROW><EDU>No</EDU></ROW></DATA>';
    if (xml.includes('MCPLoadedCompaniesList')) {
      return '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Alpha Co" RESERVEDNAME="" /><COMPANY NAME="Beta Co" RESERVEDNAME="" /></COLLECTION></DATA></BODY></ENVELOPE>';
    }
    const isBeta = xml.includes('Beta Co');
    if (xml.includes('##SVCurrentCompany')) {
      return `<DATA><ROW><NAME>${isBeta ? 'Beta Co' : 'Alpha Co'}</NAME></ROW></DATA>`;
    }
    if (xml.includes('<TYPE>Group</TYPE>')) {
      return '<DATA><ROW><F01>Sales Accounts</F01><F02></F02><F03>PL</F03><F04>C</F04><F05>Y</F05></ROW><ROW><F01>Indirect Expenses</F01><F02></F02><F03>PL</F03><F04>D</F04><F05>N</F05></ROW></DATA>';
    }
    if (xml.includes('FldIsRev')) {
      const ledger = isBeta ? 'Beta Cloud Revenue' : 'Alpha M365 Revenue';
      const amt = isBeta ? '99000' : '50000';
      return `<DATA><ROW><F01>${ledger}</F01><F02>Sales Accounts</F02><F03>1</F03><F04>0</F04><F05>${amt}</F05></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>1</F03><F04>0</F04><F05>-10000</F05></ROW></DATA>`;
    }
    if (xml.includes('FltrPL')) {
      const ledger = isBeta ? 'Beta Cloud Revenue' : 'Alpha M365 Revenue';
      const amt = isBeta ? '99000' : '50000';
      return `<DATA><ROW><F01>${ledger}</F01><F02>Sales Accounts</F02><F03>${amt}</F03></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>-10000</F03></ROW></DATA>`;
    }
    if (xml.includes('Fld06') && xml.includes('<TYPE>Ledger</TYPE>')) {
      const ledger = isBeta ? 'Beta Secret Ledger' : 'Alpha Operating Ledger';
      const amt = isBeta ? '99000' : '50000';
      return `<DATA><ROW><F01>${ledger}</F01><F02>Sales Accounts</F02><F03>0</F03><F04>0</F04><F05>${amt}</F05><F06>${amt}</F06></ROW></DATA>`;
    }
    if (xml.includes('<TYPE>CostCentre</TYPE>')) {
      return '<DATA><ROW><F01>M365</F01><F02></F02><F03>Primary</F03><F04>0</F04><F05>0</F05><F06>50000</F06><F07>50000</F07></ROW></DATA>';
    }
    return '<DATA></DATA>';
  });

  const verifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: AUDIENCE,
    requiredScopes: ['mcp.access'],
    jwksRefreshCooldownMs: 100,
    nowMs: () => nowMs,
    fetchImpl: async () => new Response(JSON.stringify({ keys: jwksKeys }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  const oidA = '11111111-1111-1111-1111-111111111111';
  const oidB = '22222222-2222-2222-2222-222222222222';
  const policy = parseAccessPolicy({
    users: {
      [oidA]: { companies: ['Alpha Co'] },
      [oidB]: { companies: ['Beta Co'] },
    },
  });

  const h = await startEntraHttp({
    entraVerifier: verifier,
    accessPolicy: policy,
    maxSessions: 2,
    sessionIdleTtlMs: 60_000,
  });

  const tokenA = () => signJwt(makeBaseClaims(Math.floor(nowMs / 1000), { oid: oidA }), key1);
  const tokenB = () => signJwt(makeBaseClaims(Math.floor(nowMs / 1000), { oid: oidB }), key1);
  const auditRecords: any[] = [];
  const origConsoleLog = console.log;
  const origConsoleError = console.error;
  const captureAudit = (...logArgs: unknown[]) => {
    const first = logArgs[0];
    if (typeof first === 'string' && first.startsWith('[audit] ')) {
      try { auditRecords.push(JSON.parse(first.slice('[audit] '.length))); } catch {}
    }
  };
  console.log = (...logArgs: unknown[]) => {
    captureAudit(...logArgs);
    origConsoleLog(...logArgs);
  };
  console.error = (...logArgs: unknown[]) => {
    captureAudit(...logArgs);
    origConsoleError(...logArgs);
  };

  try {
    // 1. Metadata reflects Entra & legacy OAuth / password / status endpoints return 404.
    const meta = await fetch(`${h.base}/.well-known/oauth-protected-resource`);
    assert.equal(meta.status, 200);
    const metaJson = await meta.json() as any;
    assert.deepEqual(metaJson.authorization_servers, [ISSUER]);
    assert.deepEqual(metaJson.scopes_supported, ['mcp.access']);

    for (const disabledRoute of [
      { method: 'GET', path: '/.well-known/oauth-authorization-server' },
      { method: 'POST', path: '/register' },
      { method: 'GET', path: '/authorize' },
      { method: 'POST', path: '/token' },
      { method: 'GET', path: '/reports/auth?next=%2Freports%2Fabc' },
      { method: 'GET', path: '/status' },
    ]) {
      const r = await fetch(`${h.base}${disabledRoute.path}`, { method: disabledRoute.method });
      assert.equal(r.status, 404, `Expected 404 for ${disabledRoute.method} ${disabledRoute.path}`);
    }
    assert.equal(fs.existsSync(path.join(h.dir, '.oauth-clients.json')), false);
    assert.equal(fs.existsSync(path.join(h.dir, '.oauth-tokens.json')), false);

    // 2. Unauthenticated MCP / report requests return 401 + WWW-Authenticate.
    const unauthMcp = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(unauthMcp.status, 401);
    assert.match(unauthMcp.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    const unauthReport = await fetch(`${h.base}/reports/nonexistent123`);
    assert.equal(unauthReport.status, 401);
    assert.match(unauthReport.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    // 3. User A opens session and completes MCP handshake.
    const initA = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}` },
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(initA.status, 200);
    const sessionA = initA.headers.get('mcp-session-id')!;
    assert.ok(sessionA);
    await initA.body?.cancel();

    const notifA = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.ok(notifA.status >= 200 && notifA.status < 300);

    // 4. tools/list exposes strictly REVIEW_READONLY_TOOLS (no SQL, writes, GUI, company-load, raw-xml).
    const listRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(listRes.status, 200);
    const listRpc = await parseMcpRpcResponse(listRes);
    const toolNames: string[] = listRpc.result.tools.map((t: any) => t.name);
    assert.ok(toolNames.length > 0);
    for (const name of toolNames) {
      assert.ok(REVIEW_READONLY_TOOLS.has(name), `Disallowed tool exposed in review-readonly: ${name}`);
    }
    for (const forbidden of ['query-database', 'create-voucher', 'gui-screenshot', 'load-company', 'list-companies', 'tally-raw-xml-probe']) {
      assert.equal(toolNames.includes(forbidden), false, `Forbidden tool ${forbidden} must not be registered`);
    }

    // Direct invocation of unregistered query-database must fail.
    const callQueryDb = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'query-database', arguments: { sql: 'SELECT 1' } },
      }),
    });
    const callQueryDbRpc = await parseMcpRpcResponse(callQueryDb);
    assert.ok(callQueryDbRpc.error || callQueryDbRpc.result?.isError === true);

    // 5. status & list-loaded-companies only disclose User A's authorized company (Alpha Co).
    const statusRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'status', arguments: {} } }),
    });
    const statusJson = JSON.parse((await parseMcpRpcResponse(statusRes)).result.content[0].text);
    assert.equal(statusJson.tallyReachable, true);
    assert.equal(statusJson.readonly, true);
    assert.equal(statusJson.profile, 'review-readonly');
    assert.deepEqual(statusJson.authorizedCompanies, ['Alpha Co']);
    assert.equal('tallyLocation' in statusJson, false);

    const companiesRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list-loaded-companies', arguments: {} } }),
    });
    const companiesText = (await parseMcpRpcResponse(companiesRes)).result.content[0].text as string;
    assert.match(companiesText, /Alpha Co/);
    assert.doesNotMatch(companiesText, /Beta Co/);

    // 6. Cross-user session hijack rejected across POST, GET, DELETE.
    const hijackPost = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenB()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
    });
    assert.equal(hijackPost.status, 403);

    const hijackGet = await fetch(`${h.base}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${tokenB()}`, 'mcp-session-id': sessionA },
    });
    assert.equal(hijackGet.status, 403);

    const hijackDelete = await fetch(`${h.base}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenB()}`, 'mcp-session-id': sessionA },
    });
    assert.equal(hijackDelete.status, 403);

    // 7. Cross-company RBAC rejects Beta Co BEFORE calling Tally.
    const reqCountBefore = fake.requests.length;
    const deniedTbRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'trial-balance', arguments: { targetCompany: 'Beta Co', fromDate: '2026-04-01', toDate: '2027-03-31' } },
      }),
    });
    const deniedTbRpc = await parseMcpRpcResponse(deniedTbRes);
    assert.equal(deniedTbRpc.result?.isError, true);
    assert.equal(fake.requests.length, reqCountBefore, 'Unauthorized company request must never query Tally');

    const deniedExcelRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenA()}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'generate-excel-report',
          arguments: { reportType: 'm365_profitability_quarterly', targetCompany: 'Beta Co', financialYear: '2026-27' },
        },
      }),
    });
    const deniedExcelRpc = await parseMcpRpcResponse(deniedExcelRes);
    assert.equal(deniedExcelRpc.result?.isError, true);
    assert.equal(fake.requests.length, reqCountBefore, 'Unauthorized Excel generation must never query Tally');

    // 8. Token refresh / JWKS rotation on same MCP session succeeds for Alpha Co -> DuckDB tableID.
    jwksKeys = [key1.jwk, key2.jwk];
    nowMs += 500;
    const rotatedTokenA = signJwt(makeBaseClaims(Math.floor(nowMs / 1000), { oid: oidA }), key2);
    const alphaTbRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'trial-balance', arguments: { targetCompany: 'Alpha Co', fromDate: '2026-04-01', toDate: '2027-03-31' } },
      }),
    });
    assert.equal(alphaTbRes.status, 200);
    const alphaTbJson = JSON.parse((await parseMcpRpcResponse(alphaTbRes)).result.content[0].text);
    assert.ok(alphaTbJson.tableID);

    // Custom SQL on export-table-to-excel is rejected in review-readonly.
    const sqlExportRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'export-table-to-excel',
          arguments: { sql: `SELECT * FROM ${alphaTbJson.tableID}`, title: 'Should Fail', targetCompany: 'Alpha Co' },
        },
      }),
    });
    assert.equal((await parseMcpRpcResponse(sqlExportRes)).result?.isError, true);

    // Valid tableID export works for User A.
    const validExportRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'export-table-to-excel',
          arguments: { tableID: alphaTbJson.tableID, title: 'Alpha TB', targetCompany: 'Alpha Co' },
        },
      }),
    });
    const validExportJson = JSON.parse((await parseMcpRpcResponse(validExportRes)).result.content[0].text);
    assert.equal(validExportJson.ok, true);
    assert.equal(validExportJson.downloadAuthMode, 'entra-bearer');
    assert.equal(validExportJson.downloadUrl.includes('token='), false);

    // 9. User B opens sessionB, cannot use User A's tableID, and cannot download User A's Excel report.
    const initB = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenB()}` },
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(initB.status, 200);
    const sessionB = initB.headers.get('mcp-session-id')!;
    await initB.body?.cancel();
    await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenB()}`, 'mcp-session-id': sessionB },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });

    const crossTableRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tokenB()}`, 'mcp-session-id': sessionB },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'export-table-to-excel',
          arguments: { tableID: alphaTbJson.tableID, title: 'Stolen TB', targetCompany: 'Beta Co' },
        },
      }),
    });
    assert.equal((await parseMcpRpcResponse(crossTableRes)).result?.isError, true);

    // Principal-bound report download check.
    const dlUserB = await fetch(validExportJson.downloadUrl, {
      headers: { Authorization: `Bearer ${tokenB()}` },
    });
    assert.equal(dlUserB.status, 403);

    const dlUserA = await fetch(validExportJson.downloadUrl, {
      headers: { Authorization: `Bearer ${rotatedTokenA}` },
    });
    assert.equal(dlUserA.status, 200);
    assert.equal(dlUserA.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const wb = readXlsx(Buffer.from(await dlUserA.arrayBuffer()), 'Report Data');
    assert.equal(wb.rows[4]!.cells[0], 'Alpha Operating Ledger');

    // Generate M365 Quarterly Profitability Excel report for Alpha Co -> entra-bearer download isolation.
    const alphaM365Res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}`, 'mcp-session-id': sessionA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'generate-excel-report',
          arguments: { reportType: 'm365_profitability_quarterly', targetCompany: 'Alpha Co', financialYear: '2026-27' },
        },
      }),
    });
    const alphaM365Json = JSON.parse((await parseMcpRpcResponse(alphaM365Res)).result.content[0].text);
    assert.equal(alphaM365Json.ok, true);
    assert.equal(alphaM365Json.downloadAuthMode, 'entra-bearer');
    assert.equal(alphaM365Json.downloadUrl.includes('token='), false);
    assert.equal((await fetch(alphaM365Json.downloadUrl, { headers: { Authorization: `Bearer ${tokenB()}` } })).status, 403);
    const dlM365A = await fetch(alphaM365Json.downloadUrl, { headers: { Authorization: `Bearer ${rotatedTokenA}` } });
    assert.equal(dlM365A.status, 200);
    assert.ok(readXlsx(Buffer.from(await dlM365A.arrayBuffer()), 'Quarterly Profitability').rows.length > 5);

    // 10. maxSessions (2) cap rejects 3rd initialize with 503; DELETE frees a slot.
    const initThirdCap = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}` },
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(initThirdCap.status, 503);

    const delA = await fetch(`${h.base}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${rotatedTokenA}`, 'mcp-session-id': sessionA },
    });
    assert.equal(delA.status, 200);

    const initAfterDel = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${rotatedTokenA}` },
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(initAfterDel.status, 200);
    await initAfterDel.body?.cancel();

    // 11. Audit log records principal identity and redacts SQL / financial payloads in review-readonly mode.
    assert.ok(auditRecords.length >= 6);
    assert.ok(auditRecords.every(r => typeof r.principalOid === 'string' && typeof r.correlationId === 'string'));
    const serializedAudit = JSON.stringify(auditRecords);
    assert.doesNotMatch(serializedAudit, /SELECT \* FROM/);
    assert.doesNotMatch(serializedAudit, /Alpha Operating Ledger/);
    assert.doesNotMatch(serializedAudit, /downloadUrl/);
  } finally {
    console.log = origConsoleLog;
    console.error = origConsoleError;
    await h.close();
    await fake.close();
    fs.rmSync(dirState, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
});

test('Idle MCP sessions expire and are pruned on subsequent requests', async () => {
  const key1 = makeRsaKey('kid-ttl-1');
  const nowSec = Math.floor(Date.now() / 1000);
  const verifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: AUDIENCE,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [key1.jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  const policy = parseAccessPolicy({ defaultCompanies: ['Alpha Co'] });
  const h = await startEntraHttp({
    entraVerifier: verifier,
    accessPolicy: policy,
    sessionIdleTtlMs: 1000,
  });

  try {
    const token = signJwt(makeBaseClaims(nowSec), key1);
    const initRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id')!;
    await initRes.body?.cancel();

    await new Promise(resolve => setTimeout(resolve, 1100));

    const expiredRes = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}`, 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(expiredRes.status, 400);
  } finally {
    await h.close();
  }
});
