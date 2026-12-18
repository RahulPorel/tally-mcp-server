import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { EntraBrowserAuth } from './auth/entra-browser.mjs';
import { EntraJwtVerifier } from './auth/entra.mjs';
import { AccessPolicy } from './auth/policy.mjs';
import { createHttpApp } from './http-app.mjs';
import { buildWorkbookPdf } from './pdf-writer.mjs';
import { ReportStore } from './reports/store.mjs';
import { buildExcelFromStructuredTable } from './reports/table-export.mjs';
import { readXlsx } from './spreadsheet.mjs';
import { startFakeTally } from './testkit-fake-tally.mjs';
import { postTallyXML } from './tally.mjs';
import { buildWorkbookXlsx, type SheetSpec } from './xlsx-writer.mjs';

const TENANT_ID = '11111111-2222-3333-4444-555555555555';
const CLIENT_ID = '99999999-8888-7777-6666-555555555555';
const AUDIENCE = `api://${CLIENT_ID}`;
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;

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
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: key.kid }), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf8'), key.privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function extractDecompressedPdfText(pdfBuf: Buffer): string {
  const raw = pdfBuf.toString('latin1');
  const out: string[] = [];
  let cursor = 0;
  while (true) {
    const startMarker = raw.indexOf('stream\n', cursor);
    if (startMarker < 0) break;
    const dataStart = startMarker + 'stream\n'.length;
    const dataEnd = raw.indexOf('\nendstream', dataStart);
    if (dataEnd < 0) break;
    const compressed = pdfBuf.subarray(dataStart, dataEnd);
    try {
      out.push(zlib.inflateSync(compressed).toString('latin1'));
    } catch {
      out.push(compressed.toString('latin1'));
    }
    cursor = dataEnd + '\nendstream'.length;
  }
  return out.join('\n');
}

function extractSetCookies(res: Response): Map<string, string> {
  const headersObj = res.headers as unknown as { getSetCookie?: () => string[] };
  const list = typeof headersObj.getSetCookie === 'function'
    ? headersObj.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  const map = new Map<string, string>();
  for (const cookieStr of list) {
    const nv = cookieStr.split(';', 1)[0] ?? '';
    const eq = nv.indexOf('=');
    if (eq > 0) {
      map.set(nv.slice(0, eq).trim(), nv.slice(eq + 1).trim());
    }
  }
  return map;
}

test('buildWorkbookPdf produces valid multi-page compressed PDF 1.4 with Indian formatting and safe WinAnsi text', () => {
  const manyRows: SheetSpec['rows'] = [
    [{ type: 'string', value: 'Profit & Loss Statement — Matrix Test Co', style: 'title' }],
    [{ type: 'string', value: 'Period: 2026-04-01 to 2027-03-31 | Currency: ₹ INR — FY26–27', style: 'subtitle' }],
    [],
    [
      { type: 'string', value: 'Particulars', style: 'header' },
      { type: 'string', value: 'Schedule', style: 'header' },
      { type: 'string', value: 'Amount (₹)', style: 'header' },
      { type: 'string', value: '% Share', style: 'header' },
      { type: 'string', value: 'Cr Particulars', style: 'dividerHeader' },
      { type: 'string', value: 'Cr Amount', style: 'dividerCurrencyBold' },
    ],
    [
      { type: 'string', value: 'M365 Service Billing', style: 'textIndent' },
      { type: 'string', value: 'Direct Incomes', style: 'text' },
      { type: 'number', value: 9593702.82, style: 'currency' },
      { type: 'formula', formula: 'C5/C5', value: 1.0, style: 'percent' },
      { type: 'string', value: 'Gross Profit', style: 'dividerText' },
      { type: 'number', value: -357964.12, style: 'dividerCurrencyBold' },
    ],
  ];
  for (let i = 0; i < 65; i++) {
    manyRows.push([
      { type: 'string', value: `Expense Ledger ${i + 1}`, style: i % 2 === 1 ? 'textZebra' : 'text' },
      { type: 'string', value: 'Indirect Expenses', style: i % 2 === 1 ? 'textZebra' : 'text' },
      { type: 'number', value: 1000.5 + i, style: i % 2 === 1 ? 'currencyZebra' : 'currency' },
      { type: 'number', value: 0.015, style: 'percent' },
      { type: 'string', value: '', style: 'dividerText' },
      { type: 'number', value: 0, style: 'dividerCurrency' },
    ]);
  }
  manyRows.push([
    { type: 'string', value: 'Net Profit', style: 'labelTotal' },
    { type: 'string', value: '', style: 'labelTotal' },
    { type: 'number', value: 20806.46, style: 'currencyTotal' },
    { type: 'number', value: 0.0022, style: 'percentTotal' },
    { type: 'string', value: 'Total', style: 'dividerCurrencyTotal' },
    { type: 'number', value: 20806.46, style: 'dividerCurrencyTotal' },
  ]);

  const pdf = buildWorkbookPdf(
    [
      {
        name: 'P&L Statement',
        rows: manyRows,
        merges: [
          { startRow: 1, startCol: 1, endRow: 1, endCol: 6 },
          { startRow: 2, startCol: 1, endRow: 2, endCol: 6 },
        ],
        landscape: true,
      },
    ],
    { title: 'Profit & Loss Statement', company: 'Matrix Test Co' },
  );

  const rawText = pdf.toString('latin1');
  assert.ok(rawText.startsWith('%PDF-1.4\n'), 'Must start with PDF 1.4 header');
  assert.ok(rawText.includes('xref\n') && rawText.endsWith('%%EOF\n'), 'Must contain valid xref and EOF');
  assert.ok(rawText.includes('/Count 2') || rawText.includes('/Count 3'), 'Must paginate long table across multiple pages');

  const streamText = extractDecompressedPdfText(pdf);
  assert.ok(streamText.includes('Rs. INR'), 'Must convert rupee symbol cleanly for WinAnsi Helvetica');
  assert.ok(streamText.includes('95,93,702.82'), 'Must preserve Indian comma grouping');
  assert.ok(streamText.includes('-3,57,964.12'), 'Must preserve signed amounts');
  assert.ok(streamText.includes('Page 1 of '), 'Must stamp running page footer');
  assert.ok(streamText.includes('Page 2 of '), 'Must include continuation page footer');
});

test('ReportStore.getPdf builds lazily, stays within maxTotalBytes, and expires cleanly', () => {
  let now = 1_000_000;
  const store = new ReportStore({ maxReports: 5, maxTotalBytes: 120_000, ttlMs: 30_000, now: () => now });
  const specs: SheetSpec[] = [{ name: 'Summary', rows: [['Metric', 'Amount'], ['Revenue', 150000]] }];
  const xlsx = buildWorkbookXlsx(specs);
  const rec = store.put({
    fileName: 'Test_Report.xlsx',
    reportType: 'profit_and_loss',
    title: 'Test P&L',
    company: 'Alpha Co',
    buffer: xlsx,
    sheetSpecs: specs,
  });

  const beforeBytes = store.bytes;
  const pdf1 = store.getPdf(rec.id);
  assert.ok(pdf1 && pdf1.toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(store.bytes > beforeBytes && store.bytes <= 120_000);

  const pdf2 = store.getPdf(rec.id);
  assert.equal(pdf2, pdf1, 'Second getPdf call returns cached buffer');

  now += 40_000;
  assert.equal(store.getPdf(rec.id), undefined, 'Expired report PDF must not be served');
  assert.equal(store.bytes, 0);
});

test('Entra browser OIDC download allows owner Excel + PDF download, rejects open redirects & cross-user access', async () => {
  const savedEnv = { ...process.env };
  const dirState = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-entra-browser-'));
  process.env.TALLY_MCP_STATE_DIR = dirState;
  process.env.CLAUDALLY_STATE_DIR = dirState;
  process.env.TALLY_DATA_PATH = dirState;
  process.env.READONLY_MODE = 'true';
  process.env.ENABLE_GUI_CONTROL = 'false';
  process.env.UPDATE_CHECK = 'false';

  const key1 = makeRsaKey('kid-browser-1');
  let currentOidToMint = '11111111-1111-1111-1111-111111111111';
  const oidA = '11111111-1111-1111-1111-111111111111';
  const oidB = '22222222-2222-2222-2222-222222222222';
  const tokenCalls: Array<Record<string, string>> = [];

  const fake = await startFakeTally((xml) => {
    if (xml.includes('MCPPingCollection')) return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>';
    if (xml.includes('$$LicenseInfo:IsEducationalMode')) return '<DATA><ROW><EDU>No</EDU></ROW></DATA>';
    if (xml.includes('MCPLoadedCompaniesList')) {
      return '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Alpha Co" RESERVEDNAME="" /></COLLECTION></DATA></BODY></ENVELOPE>';
    }
    if (xml.includes('##SVCurrentCompany')) return '<DATA><ROW><NAME>Alpha Co</NAME></ROW></DATA>';
    if (xml.includes('<TYPE>Group</TYPE>')) {
      return '<DATA><ROW><F01>Sales Accounts</F01><F02></F02><F03>PL</F03><F04>C</F04><F05>Y</F05></ROW></DATA>';
    }
    if (xml.includes('FldIsRev')) {
      return '<DATA><ROW><F01>M365 Billing</F01><F02>Sales Accounts</F02><F03>1</F03><F04>0</F04><F05>50000</F05></ROW></DATA>';
    }
    if (xml.includes('FltrPL')) {
      return '<DATA><ROW><F01>M365 Billing</F01><F02>Sales Accounts</F02><F03>50000</F03></ROW></DATA>';
    }
    return '<DATA></DATA>';
  });

  const verifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: AUDIENCE,
    requiredScopes: ['Tally.Read'],
    fetchImpl: async () => new Response(JSON.stringify({ keys: [key1.jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  const signUserJwt = (oid: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt({
      iss: ISSUER,
      tid: TENANT_ID,
      aud: AUDIENCE,
      oid,
      azp: CLIENT_ID,
      scp: 'Tally.Read',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 3600,
    }, key1);
  };

  let base = '';
  let handler: any;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  base = `http://127.0.0.1:${addr.port}`;

  const browserAuth = new EntraBrowserAuth({
    tenantId: TENANT_ID,
    clientId: CLIENT_ID,
    clientSecret: 'test-client-secret-not-real',
    redirectUri: `${base}/reports/auth/callback`,
    scopes: ['openid', 'profile', `api://${CLIENT_ID}/Tally.Read`],
    verifier,
    authorizeEndpoint: 'https://login.microsoftonline.com/test/oauth2/v2.0/authorize',
    tokenEndpoint: 'https://login.microsoftonline.com/test/oauth2/v2.0/token',
    fetchImpl: async (_url, init) => {
      const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      tokenCalls.push(form);
      return new Response(JSON.stringify({
        token_type: 'Bearer',
        access_token: signUserJwt(currentOidToMint),
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const policy = new AccessPolicy({
    users: {
      [oidA]: { companies: ['Alpha Co'] },
      [oidB]: { companies: ['Alpha Co'] },
    },
  });

  const created = createHttpApp({
    authMode: 'entra-jwt',
    mcpProfile: 'review-readonly',
    entraVerifier: verifier,
    entraBrowserAuth: browserAuth,
    accessPolicy: policy,
    mcpDomain: base,
    stateDir: dirState,
    authRateLimitMax: 1000,
  });
  handler = created.app;

  try {
    // 1. User A initializes MCP and generates P&L report -> gets BOTH downloadUrl & pdfDownloadUrl.
    const jwtA = signUserJwt(oidA);
    const initRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'browser-test', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id')!;

    await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${jwtA}`,
        'mcp-session-id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });

    const genRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${jwtA}`,
        'mcp-session-id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'generate-excel-report',
          arguments: {
            reportType: 'profit_and_loss',
            targetCompany: 'Alpha Co',
            fromDate: '2026-04-01',
            toDate: '2027-03-31',
          },
        },
      }),
    });
    assert.equal(genRes.status, 200);
    const genBodyText = await genRes.text();
    const dataLine = genBodyText.split(/\r?\n/).find(l => l.startsWith('data:'))?.slice(5).trim() ?? genBodyText;
    const rpcPayload = JSON.parse(dataLine);
    const toolOut = JSON.parse(rpcPayload.result.content[0].text);

    assert.ok(toolOut.downloadUrl.startsWith(`${base}/reports/`));
    assert.equal(toolOut.pdfDownloadUrl, `${toolOut.downloadUrl}?format=pdf`);

    // 2. Non-browser API call without token STILL receives 401 + WWW-Authenticate.
    const apiUnauth = await fetch(toolOut.pdfDownloadUrl);
    assert.equal(apiUnauth.status, 401);
    assert.match(apiUnauth.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    // 3. Open-redirect validation rejects external URLs & unexpected query strings.
    const evilRedirect = await fetch(`${base}/reports/auth/login?next=https://evil.example`);
    assert.equal(evilRedirect.status, 400);
    const tokenParamRedirect = await fetch(`${base}/reports/auth/login?next=${encodeURIComponent(`/reports/${toolOut.reportId}?token=leak`)}`);
    assert.equal(tokenParamRedirect.status, 400);

    // 4. Browser click on ?format=pdf redirects to /reports/auth/login preserving ?format=pdf.
    const browserPdfClick = await fetch(toolOut.pdfDownloadUrl, {
      redirect: 'manual',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    assert.equal(browserPdfClick.status, 302);
    const loginLoc = browserPdfClick.headers.get('location')!;
    assert.equal(loginLoc, `/reports/auth/login?next=${encodeURIComponent(`/reports/${toolOut.reportId}?format=pdf`)}`);

    // 5. Following /reports/auth/login redirects to Entra v2.0 authorize with S256 PKCE + sets OIDC cookie.
    const loginStep = await fetch(`${base}${loginLoc}`, { redirect: 'manual' });
    assert.equal(loginStep.status, 302);
    const entraUrl = new URL(loginStep.headers.get('location')!);
    assert.equal(entraUrl.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(entraUrl.searchParams.get('code_challenge_method'), 'S256');
    const state = entraUrl.searchParams.get('state')!;
    const oidcCookies = extractSetCookies(loginStep);
    const rawOidcCookie = oidcCookies.get('tally_report_oidc')!;
    assert.ok(rawOidcCookie);

    // 6. Wrong state on /reports/auth/callback fails 401 cleanly.
    const badState = await fetch(`${base}/reports/auth/callback?code=abc&state=tampered`, {
      headers: { Cookie: `tally_report_oidc=${rawOidcCookie}` },
    });
    assert.equal(badState.status, 401);

    // 7. User A completes callback -> sets tally_report_session cookie and redirects 303 to PDF.
    currentOidToMint = oidA;
    const cbRes = await fetch(`${base}/reports/auth/callback?code=valid-code-123&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: { Cookie: `tally_report_oidc=${rawOidcCookie}` },
    });
    assert.equal(cbRes.status, 303);
    assert.equal(cbRes.headers.get('location'), `/reports/${toolOut.reportId}?format=pdf`);
    assert.equal(tokenCalls[0]?.client_id, CLIENT_ID);
    assert.equal(tokenCalls[0]?.grant_type, 'authorization_code');
    assert.ok(tokenCalls[0]?.code_verifier);
    const cbCookies = extractSetCookies(cbRes);
    const sessionA = cbCookies.get('tally_report_session')!;
    assert.ok(sessionA);

    // 8. User A downloads PDF inline (and attachment when ?download=1) and Excel using sessionA cookie.
    const pdfDl = await fetch(toolOut.pdfDownloadUrl, {
      headers: { Cookie: `tally_report_session=${sessionA}`, Accept: 'text/html' },
    });
    assert.equal(pdfDl.status, 200);
    assert.equal(pdfDl.headers.get('content-type'), 'application/pdf');
    assert.match(pdfDl.headers.get('content-disposition') ?? '', /^inline; filename=".*\.pdf"$/);
    const pdfBytes = Buffer.from(await pdfDl.arrayBuffer());
    assert.ok(pdfBytes.toString('latin1').startsWith('%PDF-1.4'));

    const pdfAttach = await fetch(`${toolOut.pdfDownloadUrl}&download=1`, {
      headers: { Cookie: `tally_report_session=${sessionA}` },
    });
    assert.equal(pdfAttach.status, 200);
    assert.match(pdfAttach.headers.get('content-disposition') ?? '', /^attachment; filename=".*\.pdf"$/);

    const xlsxDl = await fetch(toolOut.downloadUrl, {
      headers: { Cookie: `tally_report_session=${sessionA}`, Accept: 'text/html' },
    });
    assert.equal(xlsxDl.status, 200);
    assert.equal(xlsxDl.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const xlsxParsed = readXlsx(Buffer.from(await xlsxDl.arrayBuffer()), 'P&L Statement');
    assert.ok(xlsxParsed.rows.length > 5);

    // 9. Tampered session cookie does NOT bypass auth.
    const tamperedCookie = `x${sessionA.slice(1)}`;
    const tamperedAttempt = await fetch(toolOut.downloadUrl, {
      redirect: 'manual',
      headers: { Cookie: `tally_report_session=${tamperedCookie}`, Accept: 'text/html' },
    });
    assert.equal(tamperedAttempt.status, 302);

    // 10. User B signs in with a valid Entra browser session -> receives 403 Forbidden on User A's report.
    const loginB = await fetch(`${base}/reports/auth/login?next=${encodeURIComponent(`/reports/${toolOut.reportId}`)}`, { redirect: 'manual' });
    const stateB = new URL(loginB.headers.get('location')!).searchParams.get('state')!;
    const oidcB = extractSetCookies(loginB).get('tally_report_oidc')!;
    currentOidToMint = oidB;
    const cbB = await fetch(`${base}/reports/auth/callback?code=code-b&state=${encodeURIComponent(stateB)}`, {
      redirect: 'manual',
      headers: { Cookie: `tally_report_oidc=${oidcB}` },
    });
    assert.equal(cbB.status, 303);
    const sessionB = extractSetCookies(cbB).get('tally_report_session')!;

    const crossUserXlsx = await fetch(toolOut.downloadUrl, {
      headers: { Cookie: `tally_report_session=${sessionB}`, Accept: 'text/html' },
    });
    assert.equal(crossUserXlsx.status, 403);

    const crossUserPdf = await fetch(toolOut.pdfDownloadUrl, {
      headers: { Cookie: `tally_report_session=${sessionB}`, Accept: 'text/html' },
    });
    assert.equal(crossUserPdf.status, 403);
  } finally {
    created.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fake.close();
    fs.rmSync(dirState, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }
});

test('postTallyXML serializes concurrent multi-user requests strictly 1-at-a-time in FIFO order', async () => {
  const savedEnv = { ...process.env };
  let inflight = 0;
  let maxInflight = 0;
  const order: number[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf16le');
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      const match = /<ID>REQ-(\d+)<\/ID>/.exec(xml);
      if (match) order.push(Number(match[1]));
      setTimeout(() => {
        inflight--;
        res.writeHead(200, { 'Content-Type': 'text/xml;charset=utf-16' });
        res.end(Buffer.from('<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>', 'utf16le'));
      }, 8);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  process.env.TALLY_HOST = '127.0.0.1';
  process.env.TALLY_PORT = String(addr.port);

  try {
    delete process.env.TALLY_XML_MAX_CONCURRENT;
    const tasks = Array.from({ length: 8 }, (_, idx) =>
      postTallyXML(`<ENVELOPE><HEADER><ID>REQ-${idx + 1}</ID></HEADER></ENVELOPE>`),
    );
    const results = await Promise.all(tasks);
    assert.equal(results.length, 8);
    assert.equal(maxInflight, 1, `Expected maxInflight=1, got ${maxInflight}`);
    assert.deepEqual(order, [1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }
});

test('buildExcelFromStructuredTable renders Party-wise Ageing, Bill-wise Ageing, and PDF for bills-outstanding', () => {
  const wb = buildExcelFromStructuredTable({
    title: 'Outstanding Debtors Ageing as of 31 Mar 2027',
    company: 'Matrix (Working 2025-26)',
    sourceRef: 't_test_bills',
    table: {
      columns: [
        { name: 'bill_date', type: 'date' },
        { name: 'reference_number', type: 'string' },
        { name: 'outstanding_amount', type: 'number' },
        { name: 'party_name', type: 'string' },
        { name: 'overdue_days', type: 'number' },
      ],
      rows: [
        ['2027-03-15', 'INV-01', -10000, 'Alpha Traders', 16],
        ['2027-02-01', 'INV-02', -25000, 'Beta Corp', 45],
        ['2027-01-10', 'INV-03', -40000, 'Beta Corp', 75],
        ['2026-11-20', 'INV-04', -60000, 'Gamma Ltd', 101],
      ],
    },
  });

  assert.deepEqual(wb.sheets, ['Party-wise Ageing', 'Bill-wise Ageing', 'Metadata']);
  assert.equal(wb.summary.partyCount, 3);
  assert.equal(wb.summary.billCount, 4);
  assert.equal(wb.summary.totalOutstanding, 135000);
  assert.deepEqual(wb.summary.ageingBuckets, {
    '0-30 Days': 10000,
    '31-60 Days': 25000,
    '61-90 Days': 40000,
    'Above 90 Days': 60000,
  });

  const partySheet = readXlsx(wb.buffer, 'Party-wise Ageing');
  const pHeaderIdx = partySheet.rows.findIndex(r => r.cells[0] === 'Party Name');
  assert.ok(pHeaderIdx >= 0);
  assert.equal(partySheet.rows[pHeaderIdx + 1]!.cells[0], 'Beta Corp'); // sorted descending by Total Outstanding (65,000)
  assert.equal(partySheet.rows[pHeaderIdx + 1]!.cells[6], 65000);

  const billSheet = readXlsx(wb.buffer, 'Bill-wise Ageing');
  const bHeaderIdx = billSheet.rows.findIndex(r => r.cells[4] === 'Ageing Bucket');
  assert.ok(bHeaderIdx >= 0);
  const grandRow = billSheet.rows.find(r => r.cells[0] === 'Grand Total')!;
  assert.ok(grandRow);
  assert.equal(grandRow.cells[3] ?? '', ''); // Overdue days is NOT summed!

  const pdf = buildWorkbookPdf(wb.sheetSpecs!, { title: wb.title, company: wb.company });
  assert.ok(pdf.toString('latin1').startsWith('%PDF-1.4'));
});
