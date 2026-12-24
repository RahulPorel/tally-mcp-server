import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EntraJwtVerifier } from './auth/entra.mjs';
import {
  AccessPolicy,
  expandExcludedGroupHierarchy,
  filterReportRowsByPolicy,
  parseAccessPolicy,
  REVIEW_READONLY_TOOLS,
} from './auth/policy.mjs';
import { createHttpApp, type HttpAppOptions } from './http-app.mjs';
import { readXlsx } from './spreadsheet.mjs';
import { handlePull, pushXml } from './tally.mjs';
import { startFakeTally } from './testkit-fake-tally.mjs';

const TENANT_ID = '48af3af8-817e-42f2-b1e6-a7407e682b7e';
const AUDIENCE = 'api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3';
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

function signJwt(claims: Record<string, unknown>, key: SigningKey): string {
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: key.kid }), 'utf-8').toString('base64url');
  const p = Buffer.from(JSON.stringify(claims), 'utf-8').toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf-8'), key.privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeClaims(nowSec: number, oid: string, roles: string[], scp = 'Tally.Read'): Record<string, unknown> {
  return {
    iss: ISSUER,
    tid: TENANT_ID,
    aud: AUDIENCE,
    oid,
    azp: '5d430b98-d7c9-4c19-a2ce-4e24874d8cc3',
    scp,
    roles,
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 3600,
  };
}

async function parseMcpRpcResponse(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') ?? '';
  const body = await res.text();
  if (ct.includes('text/event-stream')) {
    const events: any[] = [];
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data && data !== '[DONE]') events.push(JSON.parse(data));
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
    clientInfo: { name: 'rbac-test-client', version: '1.0.0' },
  },
};

async function startHttp(options: Partial<HttpAppOptions> & { entraVerifier: EntraJwtVerifier; accessPolicy: AccessPolicy }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-rbac-'));
  let handler: http.RequestListener = (_req, res) => { res.statusCode = 503; res.end(); };
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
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
    close: async () => {
      created.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function initSession(base: string, token: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
    body: JSON.stringify(INITIALIZE_BODY),
  });
  assert.equal(res.status, 200);
  const sid = res.headers.get('mcp-session-id');
  assert.ok(sid, 'Expected mcp-session-id header');
  return sid;
}

async function callRpc(base: string, token: string, sid: string, id: number, method: string, params: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}`, 'mcp-session-id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: res.status, rpc: await parseMcpRpcResponse(res) };
}

test('AccessPolicy v2 validates schemas, preserves legacy policies, and resolves role union & exclusions', () => {
  assert.throws(() => parseAccessPolicy({ users: { u1: { companies: ['*'], allowedTools: 'bad' } } }));
  assert.throws(() => parseAccessPolicy({ roles: { r1: { companies: ['*'], billNatures: ['invalid'] } } }));
  assert.throws(() => parseAccessPolicy({ roles: { r1: { companies: ['*'], partyTypes: ['other'] } } }));

  const legacy = parseAccessPolicy({ roles: { 'Tally.Admin': { companies: ['*'] } } });
  const legacyUser = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'u1', scopes: [], roles: ['tally.admin'], groups: [] };
  assert.equal(legacy.isCompanyAllowed(legacyUser, 'Matrix Co'), true);
  assert.equal(legacy.isToolAllowed(legacyUser, 'profit-loss'), true);
  assert.equal(legacy.isReportTypeAllowed(legacyUser, 'profit_and_loss'), true);
  assert.equal(legacy.isCollectionAllowed(legacyUser, 'ledger'), true);
  assert.equal(legacy.allowedBillNatures(legacyUser), '*');
  assert.equal(legacy.allowedPartyTypes(legacyUser), '*');
  assert.deepEqual(legacy.excludedLedgerGroups(legacyUser), []);

  const rbac = parseAccessPolicy({
    defaultCompanies: [],
    roles: {
      'Tally.Owner': { companies: ['*'], allowedTools: ['*'] },
      'Tally.Accounts': {
        companies: ['Matrix Co'],
        allowedTools: ['list-loaded-companies', 'profit-loss', 'trial-balance'],
        excludedGroups: ['Capital Account'],
      },
      'Tally.Access': {
        companies: ['Matrix Co'],
        allowedTools: ['list-loaded-companies', 'bills-outstanding', 'party-details'],
        billNatures: ['receivable'],
        partyTypes: ['debtors'],
        excludedGroups: ['Capital Account', 'Direct Expenses'],
      },
      'Tally.GST': {
        companies: ['Matrix Co'],
        allowedTools: ['list-loaded-companies', 'gstr1-summary'],
      },
    },
    users: {
      'oid-denied-gst': {
        companies: ['Matrix Co'],
        deniedTools: ['profit-loss'],
        excludedLedgers: ['Director Loan'],
      },
    },
  });

  // Unassigned principal is denied everything.
  const nobody = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'nobody', scopes: [], roles: [], groups: [] };
  assert.equal(rbac.isCompanyAllowed(nobody, 'Matrix Co'), false);
  assert.equal(rbac.isToolAllowed(nobody, 'list-loaded-companies'), false);
  assert.deepEqual(rbac.allowedBillNatures(nobody), []);

  // Case-insensitive role union: Access + GST gets both receivables & GSTR-1.
  const storeAndGst = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'u-combo', scopes: [], roles: ['tally.access', 'TALLY.GST'], groups: [] };
  assert.equal(rbac.isToolAllowed(storeAndGst, 'bills-outstanding'), true);
  assert.equal(rbac.isToolAllowed(storeAndGst, 'gstr1-summary'), true);
  assert.equal(rbac.isToolAllowed(storeAndGst, 'profit-loss'), false);

  // Accounts + Owner lifts role exclusions; Accounts alone keeps Capital Account excluded.
  const accountsOnly = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'u-acc', scopes: [], roles: ['Tally.Accounts'], groups: [] };
  const ownerAlso = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'u-own', scopes: [], roles: ['Tally.Accounts', 'Tally.Owner'], groups: [] };
  assert.deepEqual(rbac.excludedLedgerGroups(accountsOnly), ['Capital Account']);
  assert.deepEqual(rbac.excludedLedgerGroups(ownerAlso), []);

  // Explicit per-user deniedTools & excludedLedgers win even when role allows them.
  const overridden = { authType: 'entra-jwt' as const, tenantId: TENANT_ID, objectId: 'oid-denied-gst', scopes: [], roles: ['Tally.Accounts'], groups: [] };
  assert.equal(rbac.isToolAllowed(overridden, 'trial-balance'), true);
  assert.equal(rbac.isToolAllowed(overridden, 'profit-loss'), false);
  assert.deepEqual(rbac.excludedLedgerNames(overridden), ['Director Loan']);
});

test('expandExcludedGroupHierarchy and filterReportRowsByPolicy redact nested sub-groups & ledgers', () => {
  const coa = [
    { group_name: 'Capital Account', group_parent: '' },
    { group_name: 'Reserves & Surplus', group_parent: 'Capital Account' },
    { group_name: 'Directors Capital', group_parent: 'Reserves & Surplus' },
    { group_name: 'Sales Accounts', group_parent: '' },
  ];
  const expanded = expandExcludedGroupHierarchy(['capital account'], coa);
  assert.equal(expanded.has('capital account'), true);
  assert.equal(expanded.has('reserves & surplus'), true);
  assert.equal(expanded.has('directors capital'), true);
  assert.equal(expanded.has('sales accounts'), false);

  const tbRows = [
    { ledger_name: 'Partner Equity', group_name: 'Directors Capital', closing_balance: 500000 },
    { ledger_name: 'Director Loan', group_name: 'Unsecured Loans', closing_balance: 100000 },
    { ledger_name: 'Cloud Sales', group_name: 'Sales Accounts', closing_balance: 900000 },
  ];
  const filtered = filterReportRowsByPolicy({
    reportName: 'trial-balance',
    rows: tbRows,
    excludedGroups: expanded,
    excludedLedgers: new Set(['director loan']),
  });
  assert.equal(filtered.redactedCount, 2);
  assert.deepEqual(filtered.rows.map((r: any) => r.ledger_name), ['Cloud Sales']);
});

test('End-to-end HTTP MCP RBAC enforces role-based tools, PRM scopes, bills natures, Excel templates, and excludedGroups redaction', async () => {
  const savedEnv = { ...process.env };
  const dirState = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-rbac-env-'));
  process.env.CLAUDALLY_STATE_DIR = dirState;
  process.env.TALLY_DATA_PATH = dirState;
  process.env.READONLY_MODE = 'true';
  process.env.ENABLE_GUI_CONTROL = 'false';

  const key = makeRsaKey('kid-rbac-1');
  const fake = await startFakeTally((xml) => {
    if (xml.includes('MCPPingCollection')) return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>';
    if (xml.includes('$$LicenseInfo:IsEducationalMode')) return '<DATA><ROW><EDU>No</EDU></ROW></DATA>';
    if (xml.includes('MCPLoadedCompaniesList')) {
      return '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Matrix Co" RESERVEDNAME="" /></COLLECTION></DATA></BODY></ENVELOPE>';
    }
    if (xml.includes('##SVCurrentCompany')) return '<DATA><ROW><NAME>Matrix Co</NAME></ROW></DATA>';
    if (xml.includes('<TYPE>Group</TYPE>') || xml.includes('<TYPE>group</TYPE>')) {
      return '<DATA><ROW><F01>Capital Account</F01><F02></F02><F03>BS</F03><F04>C</F04><F05>N</F05></ROW><ROW><F01>Director Capital</F01><F02>Capital Account</F02><F03>BS</F03><F04>C</F04><F05>N</F05></ROW><ROW><F01>Sales Accounts</F01><F02></F02><F03>PL</F03><F04>C</F04><F05>Y</F05></ROW><ROW><F01>Indirect Expenses</F01><F02></F02><F03>PL</F03><F04>D</F04><F05>N</F05></ROW></DATA>';
    }
    if (xml.includes('FldPartyType')) {
      return '<DATA><ROW><F01>Acme Customer</F01><F02>Sundry Debtors</F02><F03>Sundry Debtors</F03></ROW><ROW><F01>Vendor X</F01><F02>Sundry Creditors</F02><F03>Sundry Creditors</F03></ROW></DATA>';
    }
    if (xml.includes('<TYPE>ledger</TYPE>') && !xml.includes('Fld06')) {
      return '<DATA><ROW><F01>Acme Customer</F01></ROW><ROW><F01>Director Loan</F01></ROW></DATA>';
    }
    if (xml.includes('Fld06') && xml.includes('<TYPE>Ledger</TYPE>')) {
      return '<DATA><ROW><F01>Founder Equity</F01><F02>Director Capital</F02><F03>100000</F03><F04>0</F04><F05>0</F05><F06>100000</F06></ROW><ROW><F01>M365 Sales</F01><F02>Sales Accounts</F02><F03>0</F03><F04>0</F04><F05>50000</F05><F06>50000</F06></ROW></DATA>';
    }
    if (xml.includes('FldIsRev')) {
      return '<DATA><ROW><F01>M365 Sales</F01><F02>Sales Accounts</F02><F03>1</F03><F04>0</F04><F05>50000</F05></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>1</F03><F04>0</F04><F05>-10000</F05></ROW></DATA>';
    }
    if (xml.includes('FltrPL')) {
      return '<DATA><ROW><F01>M365 Sales</F01><F02>Sales Accounts</F02><F03>50000</F03></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>-10000</F03></ROW></DATA>';
    }
    if (xml.includes('BillDate') || xml.includes('BILLDATE') || xml.includes('Overdue') || xml.includes('Receivable') || xml.includes('Payable') || xml.includes('Bill')) {
      return '<DATA><ROW><F01>2026-04-01</F01><F02>INV-01</F02><F03>-25000</F03><F04>Acme Customer</F04><F05>45</F05></ROW></DATA>';
    }
    if (xml.includes('Sundry') || xml.includes('IsDebtors') || xml.includes('PartyType')) {
      return '<DATA><ROW><F01>Acme Customer</F01><F02>Sundry Debtors</F02><F03>Sundry Debtors</F03></ROW><ROW><F01>Vendor X</F01><F02>Sundry Creditors</F02><F03>Sundry Creditors</F03></ROW></DATA>';
    }
    if (xml.includes('<TYPE>CostCentre</TYPE>')) return '<DATA></DATA>';
    return '<DATA></DATA>';
  });

  const prmScopeUri = `${AUDIENCE}/Tally.Read`;
  const verifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: AUDIENCE,
    requiredScopes: ['Tally.Read'],
    issuer: ISSUER,
    jwksUri: JWKS_URI,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [key.jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  const accessPolicy = parseAccessPolicy({
    defaultCompanies: [],
    roles: {
      'Tally.Owner': { companies: ['*'], allowedTools: ['*'], allowedReportTypes: ['*'] },
      'Tally.Accounts': {
        companies: ['Matrix Co'],
        allowedTools: [
          'list-loaded-companies', 'trial-balance', 'profit-loss', 'balance-sheet',
          'ledger-balance', 'ledger-account', 'list-excel-report-templates',
          'generate-excel-report', 'export-table-to-excel',
        ],
        allowedReportTypes: ['profit_and_loss', 'expense_sheet_quarterly'],
        excludedGroups: ['Capital Account'],
        excludedLedgers: ['Director Loan'],
      },
      'Tally.Access': {
        companies: ['Matrix Co'],
        allowedTools: [
          'list-loaded-companies', 'bills-outstanding', 'party-details',
          'list-master', 'search-master', 'export-table-to-excel',
        ],
        billNatures: ['receivable'],
        partyTypes: ['debtors'],
        allowedCollections: ['ledger', 'stockitem'],
        excludedLedgers: ['Director Loan'],
      },
    },
  });

  const srv = await startHttp({
    entraVerifier: verifier,
    accessPolicy,
    prmScopes: [prmScopeUri],
    reportDownloadAuthMode: 'entra-bearer',
  });

  try {
    // 1. PRM advertises configured ENTRA_PRM_SCOPES and 401 includes scope parameter.
    const prmRes = await fetch(`${srv.base}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json() as { scopes_supported: string[] };
    assert.deepEqual(prm.scopes_supported, [prmScopeUri]);

    const unauth = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify(INITIALIZE_BODY),
    });
    assert.equal(unauth.status, 401);
    assert.ok((unauth.headers.get('www-authenticate') ?? '').includes(`scope="${prmScopeUri}"`));

    const nowSec = Math.floor(Date.now() / 1000);
    const accessTok = signJwt(makeClaims(nowSec, 'oid-store', ['Tally.Access']), key);
    const accountsTok = signJwt(makeClaims(nowSec, 'oid-acc', ['Tally.Accounts']), key);
    const ownerTok = signJwt(makeClaims(nowSec, 'oid-owner', ['Tally.Owner']), key);

    // 2. Tally.Access: tools/list is strictly scoped and forbidden tools/natures/collections fail.
    const accessSid = await initSession(srv.base, accessTok);
    const listAccess = await callRpc(srv.base, accessTok, accessSid, 2, 'tools/list', {});
    const accessToolNames = (listAccess.rpc.result.tools as Array<{ name: string }>).map(t => t.name).sort();
    assert.deepEqual(accessToolNames, [
      'bills-outstanding', 'export-table-to-excel', 'list-loaded-companies',
      'list-master', 'party-details', 'search-master',
    ]);

    const deniedPl = await callRpc(srv.base, accessTok, accessSid, 3, 'tools/call', {
      name: 'profit-loss',
      arguments: { targetCompany: 'Matrix Co', fromDate: '2026-04-01', toDate: '2027-03-31' },
    });
    assert.ok(deniedPl.rpc.result?.isError === true || deniedPl.rpc.error);
    const deniedText = deniedPl.rpc.result?.content?.[0]?.text ?? deniedPl.rpc.error?.message ?? '';
    assert.match(deniedText, /Tool profit-loss not found|not permitted for your role/i);

    const deniedPayable = await callRpc(srv.base, accessTok, accessSid, 4, 'tools/call', {
      name: 'bills-outstanding',
      arguments: { targetCompany: 'Matrix Co', nature: 'payable', toDate: '2027-03-31' },
    });
    assert.equal(deniedPayable.rpc.result.isError, true);
    assert.match(deniedPayable.rpc.result.content[0].text, /payable/i);

    const okReceivable = await callRpc(srv.base, accessTok, accessSid, 5, 'tools/call', {
      name: 'bills-outstanding',
      arguments: { targetCompany: 'Matrix Co', nature: 'receivable', toDate: '2027-03-31' },
    });
    assert.equal(okReceivable.rpc.result.isError, undefined);

    const deniedCreditors = await callRpc(srv.base, accessTok, accessSid, 6, 'tools/call', {
      name: 'party-details',
      arguments: { targetCompany: 'Matrix Co', partyType: 'creditors' },
    });
    assert.equal(deniedCreditors.rpc.result.isError, true);

    const okDebtors = await callRpc(srv.base, accessTok, accessSid, 7, 'tools/call', {
      name: 'party-details',
      arguments: { targetCompany: 'Matrix Co' },
    });
    assert.equal(okDebtors.rpc.result.isError, undefined);
    const partyParsed = JSON.parse(okDebtors.rpc.result.content[0].text);
    assert.equal(partyParsed.count, 1);

    const deniedGroupMaster = await callRpc(srv.base, accessTok, accessSid, 8, 'tools/call', {
      name: 'list-master',
      arguments: { targetCompany: 'Matrix Co', collection: 'group' },
    });
    assert.equal(deniedGroupMaster.rpc.result.isError, true);

    const okLedgerMaster = await callRpc(srv.base, accessTok, accessSid, 9, 'tools/call', {
      name: 'list-master',
      arguments: { targetCompany: 'Matrix Co', collection: 'ledger' },
    });
    const masterPayload = JSON.parse(okLedgerMaster.rpc.result.content[0].text);
    assert.equal(masterPayload.count, 1);
    assert.ok(!String(masterPayload.rows).includes('Director Loan'));

    // 3. Tally.Accounts: report templates filtered, Capital Account stripped from TB + Excel export, P&L workbook passes.
    const accSid = await initSession(srv.base, accountsTok);
    const tplRes = await callRpc(srv.base, accountsTok, accSid, 10, 'tools/call', {
      name: 'list-excel-report-templates',
      arguments: {},
    });
    const tplJson = JSON.parse(tplRes.rpc.result.content[0].text);
    assert.deepEqual(tplJson.reports.map((r: any) => r.reportType), ['profit_and_loss', 'expense_sheet_quarterly']);

    const deniedCashFlow = await callRpc(srv.base, accountsTok, accSid, 11, 'tools/call', {
      name: 'generate-excel-report',
      arguments: { reportType: 'cash_flow', targetCompany: 'Matrix Co', fromDate: '2026-04-01', toDate: '2027-03-31' },
    });
    assert.equal(deniedCashFlow.rpc.result.isError, true);

    const okPlWorkbook = await callRpc(srv.base, accountsTok, accSid, 12, 'tools/call', {
      name: 'generate-excel-report',
      arguments: { reportType: 'profit_and_loss', targetCompany: 'Matrix Co', fromDate: '2026-04-01', toDate: '2027-03-31' },
    });
    assert.equal(okPlWorkbook.rpc.result.isError, undefined);
    const okPlData = JSON.parse(okPlWorkbook.rpc.result.content[0].text);
    assert.equal(okPlData.ok, true);

    const tbRes = await callRpc(srv.base, accountsTok, accSid, 13, 'tools/call', {
      name: 'trial-balance',
      arguments: { targetCompany: 'Matrix Co', fromDate: '2026-04-01', toDate: '2027-03-31' },
    });
    const tbData = JSON.parse(tbRes.rpc.result.content[0].text);
    assert.equal(tbData.count, 1, 'Founder Equity under nested Director Capital -> Capital Account must be stripped');

    const tbExport = await callRpc(srv.base, accountsTok, accSid, 14, 'tools/call', {
      name: 'export-table-to-excel',
      arguments: { tableID: tbData.tableID, targetCompany: 'Matrix Co', title: 'Scoped TB' },
    });
    const tbExportJson = JSON.parse(tbExport.rpc.result.content[0].text);
    const dlRes = await fetch(tbExportJson.downloadUrl, { headers: { Authorization: `Bearer ${accountsTok}` } });
    assert.equal(dlRes.status, 200);
    const wb = readXlsx(Buffer.from(await dlRes.arrayBuffer()));
    const flatText = JSON.stringify(wb.rows);
    assert.ok(flatText.includes('M365 Sales'));
    assert.ok(!flatText.includes('Founder Equity'));

    const deniedLedgerBal = await callRpc(srv.base, accountsTok, accSid, 15, 'tools/call', {
      name: 'ledger-balance',
      arguments: { targetCompany: 'Matrix Co', ledgerName: 'Director Loan', toDate: '2027-03-31' },
    });
    assert.equal(deniedLedgerBal.rpc.result.isError, true);

    // 4. Tally.Owner: full read-only toolset and unredacted Trial Balance.
    const ownerSid = await initSession(srv.base, ownerTok);
    const ownerTools = await callRpc(srv.base, ownerTok, ownerSid, 16, 'tools/list', {});
    assert.equal((ownerTools.rpc.result.tools as any[]).length, REVIEW_READONLY_TOOLS.size);
    const ownerTb = await callRpc(srv.base, ownerTok, ownerSid, 17, 'tools/call', {
      name: 'trial-balance',
      arguments: { targetCompany: 'Matrix Co', fromDate: '2026-04-01', toDate: '2027-03-31' },
    });
    assert.equal(JSON.parse(ownerTb.rpc.result.content[0].text).count, 2);
  } finally {
    await srv.close();
    await fake.close();
    process.env = savedEnv;
    fs.rmSync(dirState, { recursive: true, force: true });
  }
});

test('Tally XML client emits <SVUSERNAME>/<SVPASSWORD>, rejects HTTP >= 400, enforces byte limit, and blocks DTD/ENTITY', async () => {
  const savedEnv = { ...process.env };
  try {
    process.env.TALLY_COMPANY_USER = 'SvcRead&User';
    process.env.TALLY_COMPANY_PASSWORD = 'P@ss<Word>';

    let mode: 'ok' | 'http500' | 'huge' | 'dtd' = 'ok';
    const captured: string[] = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const xml = Buffer.concat(chunks).toString('utf16le');
        captured.push(xml);
        if (xml.includes('MCPPingCollection')) {
          res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
          res.end(Buffer.from('<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>', 'utf16le'));
          return;
        }
        if (mode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal Error');
          return;
        }
        if (mode === 'huge') {
          res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
          res.end(Buffer.from(`<DATA><ROW><VALUE>${'A'.repeat(2000)}</VALUE></ROW></DATA>`, 'utf16le'));
          return;
        }
        if (mode === 'dtd') {
          res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
          res.end(Buffer.from('<!DOCTYPE foo [<!ENTITY xxe "bar">]><DATA><ROW><F01>Sales</F01></ROW></DATA>', 'utf16le'));
          return;
        }
        if (xml.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
          res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
          res.end(Buffer.from('<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS><LASTVCHID>12</LASTVCHID></RESPONSE>', 'utf16le'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
        res.end(Buffer.from('<DATA><ROW><F01>Sales Accounts</F01></ROW></DATA>', 'utf16le'));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    process.env.TALLY_HOST = '127.0.0.1';
    process.env.TALLY_PORT = String(port);

    try {
      const okPull = await handlePull('list-master', new Map([['collection', 'group']]));
      assert.equal(okPull.error, undefined);
      const sentPullXml = captured.find(x => x.includes('<SVUSERNAME>'));
      assert.ok(sentPullXml, 'Expected <SVUSERNAME> in pull XML');
      assert.ok(sentPullXml.includes('<SVUSERNAME>SvcRead&amp;User</SVUSERNAME>'));
      assert.ok(sentPullXml.includes('<SVPASSWORD>P@ss&lt;Word&gt;</SVPASSWORD>'));
      assert.equal(sentPullXml.includes('<SVCOMPANYUSER>'), false);

      const okPush = await pushXml('<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><STATICVARIABLES></STATICVARIABLES></REQUESTDESC></IMPORTDATA></BODY></ENVELOPE>');
      assert.equal(okPush.success, true);
      const sentPushXml = captured.find(x => x.includes('Import Data'));
      assert.ok(sentPushXml?.includes('<SVUSERNAME>SvcRead&amp;User</SVUSERNAME>'));
      assert.equal(sentPushXml?.includes('<SVCOMPANYUSER>'), false);

      mode = 'http500';
      const err500 = await handlePull('list-master', new Map([['collection', 'group']]));
      assert.match(err500.error ?? '', /HTTP error 500/i);

      mode = 'huge';
      process.env.TALLY_MAX_RESPONSE_BYTES = '1024';
      const errHuge = await handlePull('list-master', new Map([['collection', 'group']]));
      assert.match(errHuge.error ?? '', /TALLY_MAX_RESPONSE_BYTES/i);
      delete process.env.TALLY_MAX_RESPONSE_BYTES;

      mode = 'dtd';
      const errDtd = await handlePull('list-master', new Map([['collection', 'group']]));
      assert.match(errDtd.error ?? '', /DTD\/ENTITY/i);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    process.env = savedEnv;
  }
});
