import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHttpApp, type HttpAppOptions } from './http-app.mjs';
import { registerMcpServer } from './mcp.mjs';
import { ReportStore } from './reports/store.mjs';
import { readXlsx } from './spreadsheet.mjs';
import { startFakeTally } from './testkit-fake-tally.mjs';
import { buildWorkbookXlsx } from './xlsx-writer.mjs';

const PASSWORD = 'excel-test-password-123';

async function startHttp(options: Partial<HttpAppOptions> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-mcp-report-http-'));
  fs.copyFileSync(path.join(import.meta.dirname, '../authorize.html'), path.join(dir, 'authorize.html'));
  let handler: http.RequestListener = (_req, res) => { res.statusCode = 503; res.end(); };
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  process.env.AUTH_RATE_LIMIT_MAX = '1000';
  const created = createHttpApp({ password: PASSWORD, mcpDomain: base, stateDir: dir, ...options });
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

test('ReportStore enforces TTL, maxReports, maxTotalBytes, signed tokens, and session cookies', () => {
  let now = 1_000_000;
  const store = new ReportStore({
    ttlMs: 10_000,
    maxReports: 2,
    maxTotalBytes: 256 * 1024,
    signingSecret: 'unit-test-secret',
    now: () => now,
  });

  const sample = Buffer.from('PK\x03\x04sample-xlsx');
  const r1 = store.put({ fileName: '../evil name?.xlsx', reportType: 'cash_flow', title: 'R1', company: 'Co', buffer: sample });
  assert.equal(r1.fileName, 'evil_name_.xlsx');
  assert.equal(store.size, 1);

  const tok = store.createSignedToken(r1.id, r1.expiresAt);
  assert.equal(store.verifySignedToken(r1.id, tok), true);
  assert.equal(store.verifySignedToken('other-id', tok), false);
  assert.equal(store.verifySignedToken(r1.id, 'bad.token'), false);

  const cookie = store.createSessionCookieValue(5_000);
  assert.equal(store.verifySessionCookieValue(cookie), true);
  assert.equal(store.verifySessionCookieValue(`${cookie}x`), false);

  const r2 = store.put({ fileName: 'r2.xlsx', reportType: 'profit_and_loss', title: 'R2', company: 'Co', buffer: sample });
  const r3 = store.put({ fileName: 'r3.xlsx', reportType: 'investment', title: 'R3', company: 'Co', buffer: sample });
  assert.equal(store.size, 2);
  assert.equal(store.get(r1.id), undefined); // evicted LRU
  assert.ok(store.get(r2.id));
  assert.ok(store.get(r3.id));

  now += 15_000;
  assert.equal(store.get(r2.id), undefined);
  assert.equal(store.verifySignedToken(r1.id, tok), false);
  assert.equal(store.verifySessionCookieValue(cookie), false);
  assert.equal(store.size, 0);
});

test('HTTP /reports/:reportId requires password cookie or Bearer auth in session-or-password mode', async () => {
  const h = await startHttp({ reportDownloadAuthMode: 'session-or-password' });
  try {
    const xlsxBuf = buildWorkbookXlsx([{ name: 'Sheet1', rows: [['Metric', 'Value'], ['Profit', 12345]] }]);
    const rec = h.reportStore.put({
      fileName: 'Test_PL.xlsx',
      reportType: 'profit_and_loss',
      title: 'Test P&L',
      company: 'Sandbox Co',
      buffer: xlsxBuf,
    });

    // Unauthenticated JSON request gets 401.
    const unauthJson = await fetch(`${h.base}/reports/${rec.id}`, { headers: { Accept: 'application/json' } });
    assert.equal(unauthJson.status, 401);

    // Browser click redirects to /reports/auth.
    const unauthBrowser = await fetch(`${h.base}/reports/${rec.id}`, { redirect: 'manual' });
    assert.equal(unauthBrowser.status, 303);
    assert.equal(unauthBrowser.headers.get('location'), `/reports/auth?next=%2Freports%2F${rec.id}`);

    // Open-redirect check on /reports/auth.
    const badNext = await fetch(`${h.base}/reports/auth?next=https://evil.example`);
    assert.equal(badNext.status, 400);

    // Wrong password returns 401.
    const badPost = await fetch(`${h.base}/reports/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ next: `/reports/${rec.id}`, password: 'wrong' }),
    });
    assert.equal(badPost.status, 401);

    // Valid password sets HttpOnly cookie and downloads valid .xlsx, even if browser sends
    // Origin: null or a mismatched Origin on an HTML <form> POST (no 500 CORS crash, and no ACAO header).
    for (const originHeader of ['null', 'https://untrusted.example']) {
      const originPost = await fetch(`${h.base}/reports/auth`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: originHeader,
        },
        body: new URLSearchParams({ next: `/reports/${rec.id}`, password: PASSWORD }),
      });
      assert.equal(originPost.status, 303);
      assert.equal(originPost.headers.get('access-control-allow-origin'), null);
    }

    const okPost = await fetch(`${h.base}/reports/auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ next: `/reports/${rec.id}`, password: PASSWORD }),
    });
    assert.equal(okPost.status, 303);
    const setCookie = okPost.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /tally_report_auth=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookiePair = setCookie.split(';')[0]!;

    const dl = await fetch(`${h.base}/reports/${rec.id}`, { headers: { Cookie: cookiePair } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(dl.headers.get('cache-control'), 'no-store, private');
    const bytes = Buffer.from(await dl.arrayBuffer());
    const parsed = readXlsx(bytes, 'Sheet1');
    assert.equal(parsed.rows[1]!.cells[1], 12345);
  } finally {
    await h.close();
  }
});

test('HTTP /reports/:reportId enforces HMAC token in signed-token mode', async () => {
  const h = await startHttp({ reportDownloadAuthMode: 'signed-token' });
  try {
    const xlsxBuf = buildWorkbookXlsx([{ name: 'Data', rows: [['A'], [42]] }]);
    const rec = h.reportStore.put({
      fileName: 'Signed.xlsx',
      reportType: 'cash_flow',
      title: 'Signed',
      company: 'Sandbox Co',
      buffer: xlsxBuf,
    });

    const missing = await fetch(`${h.base}/reports/${rec.id}`);
    assert.equal(missing.status, 401);

    const browserExpired = await fetch(`${h.base}/reports/${rec.id}?token=tampered.token`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    assert.equal(browserExpired.status, 401);
    assert.match(browserExpired.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(browserExpired.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(browserExpired.headers.get('referrer-policy'), 'no-referrer');
    assert.match(await browserExpired.text(), /Download Link Expired or Unauthorized/);

    const bad = await fetch(`${h.base}/reports/${rec.id}?token=tampered.token`);
    assert.equal(bad.status, 401);

    const tok = h.reportStore.createSignedToken(rec.id, rec.expiresAt);
    const ok = await fetch(`${h.base}/reports/${rec.id}?token=${encodeURIComponent(tok)}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(ok.headers.get('cache-control'), 'no-store, private');
    const parsed = readXlsx(Buffer.from(await ok.arrayBuffer()), 'Data');
    assert.equal(parsed.rows[1]!.cells[0], 42);
  } finally {
    await h.close();
  }
});

test('MCP tools list-excel-report-templates, generate-excel-report, and export-table-to-excel work end-to-end with fake Tally', async () => {
  const savedEnv = { ...process.env };
  const fake = await startFakeTally((xml) => {
    if (xml.includes('MCPPingCollection')) return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>';
    if (xml.includes('$$LicenseInfo:IsEducationalMode')) return '<DATA><ROW><EDU>No</EDU></ROW></DATA>';
    if (xml.includes('<TYPE>Company</TYPE>') || xml.includes('##SVCurrentCompany')) {
      return '<DATA><ROW><NAME>Sandbox Co</NAME></ROW></DATA>';
    }
    if (xml.includes('<TYPE>Group</TYPE>')) {
      return '<DATA><ROW><F01>Sales Accounts</F01><F02></F02><F03>PL</F03><F04>C</F04><F05>Y</F05></ROW><ROW><F01>Indirect Expenses</F01><F02></F02><F03>PL</F03><F04>D</F04><F05>N</F05></ROW></DATA>';
    }
    if (xml.includes('FldIsRev')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>1</F03><F04>0</F04><F05>50000</F05></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>1</F03><F04>0</F04><F05>-10000</F05></ROW></DATA>';
    }
    if (xml.includes('FltrPL')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>50000</F03></ROW><ROW><F01>Office Rent</F01><F02>Indirect Expenses</F02><F03>-10000</F03></ROW></DATA>';
    }
    if (xml.includes('Fld06') && xml.includes('<TYPE>Ledger</TYPE>')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>0</F03><F04>0</F04><F05>50000</F05><F06>50000</F06></ROW></DATA>';
    }
    if (xml.includes('<TYPE>CostCentre</TYPE>')) {
      return '<DATA><ROW><F01>M365</F01><F02></F02><F03>Primary</F03><F04>0</F04><F05>0</F05><F06>50000</F06><F07>50000</F07></ROW></DATA>';
    }
    return '<DATA></DATA>';
  });

  const reportStore = new ReportStore();
  const server = await registerMcpServer({
    reportStore,
    mcpDomain: 'https://tally.example.com',
    downloadAuthMode: 'session-or-password',
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'excel-mcp-test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  try {
    process.env.READONLY_MODE = 'true';

    const listRes = await client.callTool({ name: 'list-excel-report-templates', arguments: {} }) as any;
    const listJson = JSON.parse(listRes.content[0].text);
    assert.equal(listJson.reports.length, 8);

    const genRes = await client.callTool({
      name: 'generate-excel-report',
      arguments: {
        reportType: 'm365_profitability_quarterly',
        targetCompany: 'Sandbox Co',
        financialYear: '2025-26',
      },
    }) as any;
    assert.notEqual(genRes.isError, true, genRes.content[0]?.text);
    const genJson = JSON.parse(genRes.content[0].text);
    assert.equal(genJson.ok, true);
    assert.ok(genJson.downloadUrl.startsWith('https://tally.example.com/reports/'));
    assert.ok(genJson.reportId);
    const stored = reportStore.get(genJson.reportId);
    assert.ok(stored);
    const parsedWb = readXlsx(stored.buffer, 'Quarterly Profitability');
    assert.ok(parsedWb.rows.length > 5);

    // Also test trial-balance -> export-table-to-excel via DuckDB.
    const tbRes = await client.callTool({
      name: 'trial-balance',
      arguments: { targetCompany: 'Sandbox Co', fromDate: '2025-04-01', toDate: '2026-03-31' },
    }) as any;
    const tbJson = JSON.parse(tbRes.content[0].text);
    assert.ok(tbJson.tableID);

    const expRes = await client.callTool({
      name: 'export-table-to-excel',
      arguments: { tableID: tbJson.tableID, title: 'TB Export', targetCompany: 'Sandbox Co' },
    }) as any;
    assert.notEqual(expRes.isError, true, expRes.content[0]?.text);
    const expJson = JSON.parse(expRes.content[0].text);
    assert.equal(expJson.ok, true);
    assert.equal(expJson.summary.rowCount, 1);
    const storedTb = reportStore.get(expJson.reportId);
    assert.ok(storedTb);
    assert.equal(readXlsx(storedTb.buffer, 'Report Data').rows[4]!.cells[0], 'M365 Revenue');
  } finally {
    await client.close();
    await server.close();
    await fake.close();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
});
