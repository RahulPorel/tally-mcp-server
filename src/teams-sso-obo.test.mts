import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EntraJwtVerifier } from './auth/entra.mjs';
import { EntraOboClient, resolveApiResourceScopes } from './auth/entra-obo.mjs';
import { parseAccessPolicy } from './auth/policy.mjs';
import { createHttpApp } from './http-app.mjs';
import { readXlsx } from './spreadsheet.mjs';
import type { LlmChatClient, LlmChatMessage, LlmToolDefinition } from './teams/azure-openai.mjs';
import { AzureOpenAiClient } from './teams/azure-openai.mjs';
import { BotFrameworkAuth, isAllowedServiceUrl, validateTeamsActivity } from './teams/bot-auth.mjs';
import { BotFrameworkClient } from './teams/token-client.mjs';
import { startFakeTally } from './testkit-fake-tally.mjs';

const TENANT_ID = '48af3af8-817e-42f2-b1e6-a7407e682b7e';
const MCP_APP_ID = '5d430b98-d7c9-4c19-a2ce-4e24874d8cc3';
const BOT_APP_ID = '99999999-8888-7777-6666-555555555555';
const BOT_SECRET = 'unit-test-bot-secret';
const TOKEN_EXCHANGE_URI = `api://botid-${BOT_APP_ID}`;
const MCP_AUDIENCE = `api://${MCP_APP_ID}`;
const ENTRA_ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const ENTRA_JWKS_URI = `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`;
const BOT_OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const BOT_JWKS_URL = 'https://login.botframework.com/v1/keys';

interface SigningKey {
  kid: string;
  privateKey: crypto.KeyObject;
  jwk: Record<string, unknown>;
}

function makeRsaKey(kid: string): SigningKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return { kid, privateKey, jwk: { ...jwk, kid, use: 'sig', alg: 'RS256' } };
}

function signJwt(claims: Record<string, unknown>, key: SigningKey): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: key.kid }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), key.privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

test('resolveApiResourceScopes builds fully-qualified API scopes safely', () => {
  assert.deepEqual(
    resolveApiResourceScopes(`${MCP_AUDIENCE},${MCP_APP_ID}`, ['Tally.Read'], MCP_APP_ID),
    [`${MCP_AUDIENCE}/Tally.Read`],
  );
  assert.deepEqual(
    resolveApiResourceScopes(MCP_APP_ID, [], MCP_APP_ID),
    [`api://${MCP_APP_ID}/Tally.Read`],
  );
});

test('AzureOpenAiClient formats deployment URL, auth header, tool schemas, and tool_calls safely', async () => {
  let seenUrl = '';
  let seenKey = '';
  let seenBody: any;
  const client = new AzureOpenAiClient({
    endpoint: 'https://matrix3d-openai.openai.azure.com',
    deployment: 'gpt-4o',
    apiVersion: '2024-10-21',
    apiKey: 'test-key-123',
    fetchImpl: async (input, init) => {
      seenUrl = typeof input === 'string' ? input : input.toString();
      seenKey = (init?.headers as Record<string, string>)['api-key'] ?? '';
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'list-loaded-companies', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const out = await client.completeChat({
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ type: 'function', function: { name: 'list-loaded-companies', parameters: { type: 'object' } } }],
  });
  assert.equal(
    seenUrl,
    'https://matrix3d-openai.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21',
  );
  assert.equal(seenKey, 'test-key-123');
  assert.equal(seenBody.tool_choice, 'auto');
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0]!.function.name, 'list-loaded-companies');
});

test('EntraOboClient verifies Teams SSO JWT, isolates per-user cache, and propagates consent errors', async () => {
  const key = makeRsaKey('entra-k1');
  let nowMs = 1_750_000_000_000;
  const nowSec = () => Math.floor(nowMs / 1000);
  let tokenPostCount = 0;
  let forceConsentRequired = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === ENTRA_JWKS_URI) {
      return new Response(JSON.stringify({ keys: [key.jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`) {
      tokenPostCount += 1;
      const form = new URLSearchParams(String(init?.body ?? ''));
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      assert.equal(form.get('requested_token_use'), 'on_behalf_of');
      assert.equal(form.get('client_id'), BOT_APP_ID);
      assert.equal(form.get('client_secret'), BOT_SECRET);
      assert.equal(form.get('scope'), `${MCP_AUDIENCE}/Tally.Read`);

      if (forceConsentRequired) {
        return new Response(JSON.stringify({ error: 'interaction_required', error_codes: [65001] }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const assertion = form.get('assertion')!;
      const payload = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString('utf8')) as { oid: string };
      const downstreamJwt = signJwt(
        {
          iss: ENTRA_ISSUER,
          tid: TENANT_ID,
          aud: MCP_AUDIENCE,
          oid: payload.oid,
          scp: 'Tally.Read',
          iat: nowSec() - 5,
          nbf: nowSec() - 5,
          exp: nowSec() + 600,
        },
        key,
      );
      return new Response(JSON.stringify({ access_token: downstreamJwt, expires_in: 600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const ssoVerifier = new EntraJwtVerifier({
    tenantId: TENANT_ID,
    audience: [TOKEN_EXCHANGE_URI, BOT_APP_ID],
    requiredScopes: ['access_as_user'],
    fetchImpl: mockFetch,
    nowMs: () => nowMs,
  });

  const oboClient = new EntraOboClient({
    tenantId: TENANT_ID,
    clientId: BOT_APP_ID,
    clientSecret: BOT_SECRET,
    targetScopes: [`${MCP_AUDIENCE}/Tally.Read`],
    ssoVerifier,
    expiryMarginMs: 120_000,
    fetchImpl: mockFetch,
    nowMs: () => nowMs,
  });

  const makeSsoJwt = (oid: string, overrides: Record<string, unknown> = {}) => signJwt(
    {
      iss: ENTRA_ISSUER,
      tid: TENANT_ID,
      aud: TOKEN_EXCHANGE_URI,
      oid,
      scp: 'access_as_user',
      iat: nowSec() - 5,
      nbf: nowSec() - 5,
      exp: nowSec() + 1800,
      ...overrides,
    },
    key,
  );

  // Rejects bad SSO audience or tenant BEFORE touching Entra /token.
  const wrongAud = await oboClient.exchangeSsoToken(makeSsoJwt('oid-a', { aud: 'api://wrong' }));
  assert.equal(wrongAud.ok, false);
  assert.equal(tokenPostCount, 0);

  const wrongTenant = await oboClient.exchangeSsoToken(makeSsoJwt('oid-a', { tid: '00000000-0000-0000-0000-000000000000' }));
  assert.equal(wrongTenant.ok, false);
  assert.equal(tokenPostCount, 0);

  // User A first exchange + cache hit.
  const a1 = await oboClient.exchangeSsoToken(makeSsoJwt('oid-rahul'));
  assert.equal(a1.ok, true);
  assert.equal(a1.cached, false);
  assert.equal(a1.principal.objectId, 'oid-rahul');
  assert.equal(tokenPostCount, 1);

  const a2 = await oboClient.exchangeSsoToken(makeSsoJwt('oid-rahul'));
  assert.equal(a2.ok, true);
  assert.equal(a2.cached, true);
  assert.equal(a2.accessToken, a1.accessToken);
  assert.equal(tokenPostCount, 1);

  // User B NEVER gets User A's cached OBO token.
  const b1 = await oboClient.exchangeSsoToken(makeSsoJwt('oid-ravindra'));
  assert.equal(b1.ok, true);
  assert.equal(b1.cached, false);
  assert.equal(b1.principal.objectId, 'oid-ravindra');
  assert.notEqual(b1.accessToken, a1.accessToken);
  assert.equal(tokenPostCount, 2);

  // Approaching expiry invalidates cache cleanly.
  nowMs += 500_000;
  const aRefreshed = await oboClient.exchangeSsoToken(makeSsoJwt('oid-rahul'));
  assert.equal(aRefreshed.ok, true);
  assert.equal(aRefreshed.cached, false);
  assert.equal(tokenPostCount, 3);

  // Interaction required (consent needed) propagates interactionRequired=true cleanly.
  forceConsentRequired = true;
  const consentFail = await oboClient.exchangeSsoToken(makeSsoJwt('oid-new-user'));
  assert.equal(consentFail.ok, false);
  if (!consentFail.ok) {
    assert.equal(consentFail.interactionRequired, true);
  }
});

test('BotFrameworkAuth and validateTeamsActivity enforce strict Teams channel, tenant, JWT, and serviceUrl rules', async () => {
  const botKey = makeRsaKey('bot-k1');
  const nowSec = Math.floor(Date.now() / 1000);

  assert.equal(isAllowedServiceUrl('https://smba.trafficmanager.net/in/'), true);
  assert.equal(isAllowedServiceUrl('https://directline.botframework.com/'), true);
  assert.equal(isAllowedServiceUrl('http://smba.trafficmanager.net/in/'), false);
  assert.equal(isAllowedServiceUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedServiceUrl('https://evil.example/v3'), false);
  assert.equal(isAllowedServiceUrl('https://user:pass@smba.trafficmanager.net/'), false);

  const botAuth = new BotFrameworkAuth({
    tenantId: TENANT_ID,
    botAppId: BOT_APP_ID,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === BOT_OPENID_URL) {
        return new Response(JSON.stringify({ jwks_uri: BOT_JWKS_URL }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === BOT_JWKS_URL) {
        return new Response(JSON.stringify({ keys: [botKey.jwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const validBotJwt = signJwt(
    { iss: 'https://api.botframework.com', aud: BOT_APP_ID, iat: nowSec - 5, nbf: nowSec - 5, exp: nowSec + 600 },
    botKey,
  );
  assert.equal((await botAuth.verifyBearerHeader(`Bearer ${validBotJwt}`)).ok, true);
  assert.equal((await botAuth.verifyBearerHeader(undefined)).ok, false);

  const wrongIssuerJwt = signJwt(
    { iss: 'https://rogue.botframework.example', aud: BOT_APP_ID, exp: nowSec + 600 },
    botKey,
  );
  assert.equal((await botAuth.verifyBearerHeader(`Bearer ${wrongIssuerJwt}`)).ok, false);

  const baseActivity = {
    type: 'message',
    id: 'msg-1',
    channelId: 'msteams',
    serviceUrl: 'https://smba.trafficmanager.net/in/',
    text: 'Hi',
    from: { id: '29:user-1' },
    conversation: { id: 'a:conv-1' },
    channelData: { tenant: { id: TENANT_ID } },
  };
  assert.equal(validateTeamsActivity(baseActivity, TENANT_ID).ok, true);
  assert.equal(validateTeamsActivity({ ...baseActivity, channelId: 'directline' }, TENANT_ID).ok, false);
  assert.equal(validateTeamsActivity({ ...baseActivity, serviceUrl: 'https://evil.example' }, TENANT_ID).ok, false);
  assert.equal(
    validateTeamsActivity({ ...baseActivity, channelData: { tenant: { id: 'wrong-tenant' } } }, TENANT_ID).ok,
    false,
  );
});

test('Teams SSO + OBO end-to-end flow over POST /api/messages handles tokenExchange replay, Adaptive Cards, workbook throttling, and cross-user isolation', async () => {
  const entraKey = makeRsaKey('entra-e2e');
  const botKey = makeRsaKey('bot-e2e');
  const nowSec = Math.floor(Date.now() / 1000);

  const fakeTally = await startFakeTally((xml) => {
    if (xml.includes('MCPPingCollection')) return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>';
    if (xml.includes('$$LicenseInfo:IsEducationalMode')) return '<DATA><ROW><EDU>No</EDU></ROW></DATA>';
    if (xml.includes('MCPLoadedCompaniesList')) {
      return '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Matrix (Working 2025-26)" RESERVEDNAME="" /><COMPANY NAME="Secret Co" RESERVEDNAME="" /></COLLECTION></DATA></BODY></ENVELOPE>';
    }
    const isSecret = xml.includes('Secret Co');
    if (xml.includes('##SVCurrentCompany') || xml.includes('<TYPE>Company</TYPE>')) {
      return `<DATA><ROW><NAME>${isSecret ? 'Secret Co' : 'Matrix (Working 2025-26)'}</NAME></ROW></DATA>`;
    }
    if (xml.includes('<TYPE>Group</TYPE>')) {
      return '<DATA><ROW><F01>Sales Accounts</F01><F02></F02><F03>PL</F03><F04>C</F04><F05>Y</F05></ROW><ROW><F01>Indirect Expenses</F01><F02></F02><F03>PL</F03><F04>D</F04><F05>N</F05></ROW></DATA>';
    }
    if (xml.includes('FldIsRev')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>1</F03><F04>0</F04><F05>150000</F05></ROW><ROW><F01>Salaries</F01><F02>Indirect Expenses</F02><F03>1</F03><F04>0</F04><F05>-25000</F05></ROW></DATA>';
    }
    if (xml.includes('FltrPL')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>150000</F03></ROW><ROW><F01>Salaries</F01><F02>Indirect Expenses</F02><F03>-25000</F03></ROW></DATA>';
    }
    if (xml.includes('Fld06') && xml.includes('<TYPE>Ledger</TYPE>')) {
      return '<DATA><ROW><F01>M365 Revenue</F01><F02>Sales Accounts</F02><F03>0</F03><F04>0</F04><F05>150000</F05><F06>150000</F06></ROW></DATA>';
    }
    return '<DATA></DATA>';
  });

  const prevEnv = {
    TALLY_HOST: process.env.TALLY_HOST,
    TALLY_PORT: process.env.TALLY_PORT,
    AUTH_RATE_LIMIT_MAX: process.env.AUTH_RATE_LIMIT_MAX,
  };
  process.env.TALLY_HOST = '127.0.0.1';
  process.env.TALLY_PORT = String(fakeTally.port);
  process.env.AUTH_RATE_LIMIT_MAX = '1000';

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-teams-sso-'));
  const postedReplies: Array<{ url: string; body: any }> = [];
  const cachedBotUserTokens = new Map<string, string>();
  const serviceBase = 'http://127.0.0.1:44099';

  const mockNetworkFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === ENTRA_JWKS_URI) {
      return new Response(JSON.stringify({ keys: [entraKey.jwk] }), { status: 200 });
    }
    if (url === BOT_OPENID_URL) {
      return new Response(JSON.stringify({ jwks_uri: BOT_JWKS_URL }), { status: 200 });
    }
    if (url === BOT_JWKS_URL) {
      return new Response(JSON.stringify({ keys: [botKey.jwk] }), { status: 200 });
    }
    if (url === `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (form.get('grant_type') === 'client_credentials') {
        return new Response(JSON.stringify({ access_token: 'bot-app-token', expires_in: 3600 }), { status: 200 });
      }
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const ssoPayload = JSON.parse(Buffer.from(form.get('assertion')!.split('.')[1]!, 'base64url').toString('utf8')) as {
          oid: string;
        };
        const oboJwt = signJwt(
          {
            iss: ENTRA_ISSUER,
            tid: TENANT_ID,
            aud: MCP_AUDIENCE,
            oid: ssoPayload.oid,
            scp: 'Tally.Read',
            iat: nowSec - 5,
            nbf: nowSec - 5,
            exp: nowSec + 1800,
          },
          entraKey,
        );
        return new Response(JSON.stringify({ access_token: oboJwt, expires_in: 1800 }), { status: 200 });
      }
    }
    if (url.startsWith('https://token.botframework.com/api/usertoken/GetToken')) {
      const parsed = new URL(url);
      const userId = parsed.searchParams.get('userId') ?? '';
      const tok = cachedBotUserTokens.get(userId);
      if (!tok) return new Response(null, { status: 404 });
      return new Response(JSON.stringify({ token: tok }), { status: 200 });
    }
    if (url.startsWith('https://token.botframework.com/api/usertoken/exchange')) {
      const parsed = new URL(url);
      const userId = parsed.searchParams.get('userId') ?? '';
      const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
      if (userId && body.token) cachedBotUserTokens.set(userId, body.token);
      return new Response(JSON.stringify({ token: body.token }), { status: 200 });
    }
    if (url.startsWith('https://token.botframework.com/api/botsignin/GetSignInResource')) {
      return new Response(
        JSON.stringify({
          signInLink: 'https://token.botframework.com/api/oauthsignin?state=test',
          tokenExchangeResource: { id: 'ex-id-1', uri: TOKEN_EXCHANGE_URI },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith(serviceBase)) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.type === 'message') {
        postedReplies.push({ url, body });
      }
      return new Response(JSON.stringify({ id: 'reply-1' }), { status: 200 });
    }
    throw new Error(`Unexpected outbound fetch URL: ${url}`);
  };

  // Fake Azure OpenAI orchestrator exercising real MCP tools & 1-workbook-per-turn cap.
  const fakeLlm: LlmChatClient = {
    async completeChat({ messages }: { messages: LlmChatMessage[]; tools: LlmToolDefinition[] }) {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user' && last.content.includes('Generate P&L')) {
        return {
          content: null,
          toolCalls: [
            {
              id: 'tc-1',
              type: 'function',
              function: {
                name: 'generate-excel-report',
                arguments: JSON.stringify({
                  reportType: 'profit_and_loss',
                  targetCompany: 'Matrix (Working 2025-26)',
                  fromDate: '2025-04-01',
                  toDate: '2026-03-31',
                }),
              },
            },
            // Second workbook attempt in same turn must be blocked by orchestrator code guard!
            {
              id: 'tc-2',
              type: 'function',
              function: {
                name: 'generate-excel-report',
                arguments: JSON.stringify({
                  reportType: 'cash_flow',
                  targetCompany: 'Matrix (Working 2025-26)',
                  fromDate: '2025-04-01',
                  toDate: '2026-03-31',
                }),
              },
            },
          ],
        };
      }
      if (last.role === 'user' && last.content.includes('My companies')) {
        return {
          content: null,
          toolCalls: [
            {
              id: 'tc-co',
              type: 'function',
              function: { name: 'list-loaded-companies', arguments: '{}' },
            },
          ],
        };
      }
      const toolMsgs = messages.filter(m => m.role === 'tool');
      const lastToolJson = toolMsgs[toolMsgs.length - 1]?.content ?? '{}';
      const firstToolJson = toolMsgs[0]?.content ?? '{}';
      return {
        content: `Report result ready. first=${firstToolJson.slice(0, 120)} last=${lastToolJson.slice(0, 120)}`,
        toolCalls: [],
      };
    },
  };

  let appServer: http.Server | undefined;
  let httpApp: ReturnType<typeof createHttpApp> | undefined;

  try {
    const policy = parseAccessPolicy({
      defaultCompanies: [],
      users: {
        'oid-rahul': { companies: ['Matrix (Working 2025-26)'] },
        'oid-ravindra': { companies: ['Secret Co'] },
      },
    });

    const entraVerifier = new EntraJwtVerifier({
      tenantId: TENANT_ID,
      audience: [MCP_AUDIENCE, MCP_APP_ID],
      requiredScopes: ['Tally.Read'],
      fetchImpl: mockNetworkFetch,
    });
    const ssoVerifier = new EntraJwtVerifier({
      tenantId: TENANT_ID,
      audience: [TOKEN_EXCHANGE_URI, BOT_APP_ID],
      requiredScopes: ['access_as_user'],
      fetchImpl: mockNetworkFetch,
    });
    const entraObo = new EntraOboClient({
      tenantId: TENANT_ID,
      clientId: BOT_APP_ID,
      clientSecret: BOT_SECRET,
      targetScopes: [`${MCP_AUDIENCE}/Tally.Read`],
      ssoVerifier,
      fetchImpl: mockNetworkFetch,
    });
    const botAuth = new BotFrameworkAuth({
      tenantId: TENANT_ID,
      botAppId: BOT_APP_ID,
      allowLoopbackServiceUrlForTests: true,
      fetchImpl: mockNetworkFetch,
    });
    const tokenClient = new BotFrameworkClient({
      tenantId: TENANT_ID,
      botAppId: BOT_APP_ID,
      botAppSecret: BOT_SECRET,
      oauthConnectionName: 'Matrix3DTeamsSSO',
      tokenExchangeUri: TOKEN_EXCHANGE_URI,
      fetchImpl: mockNetworkFetch,
    });

    // Spin ephemeral local HTTP server first so mcpDomain is exact.
    let requestHandler: http.RequestListener = (_req, res) => { res.statusCode = 503; res.end(); };
    appServer = http.createServer((req, res) => requestHandler(req, res));
    await new Promise<void>(resolve => appServer!.listen(0, '127.0.0.1', resolve));
    const port = (appServer.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    httpApp = createHttpApp({
      authMode: 'entra-jwt',
      mcpProfile: 'review-readonly',
      entraVerifier,
      accessPolicy: policy,
      mcpDomain: base,
      stateDir: tempDir,
      teamsBot: { botAuth, tokenClient, entraObo, llmClient: fakeLlm },
    });
    requestHandler = httpApp.app;

    const botBearer = signJwt(
      { iss: 'https://api.botframework.com', aud: BOT_APP_ID, iat: nowSec - 5, nbf: nowSec - 5, exp: nowSec + 600 },
      botKey,
    );
    const makeUserSso = (oid: string) => signJwt(
      {
        iss: ENTRA_ISSUER,
        tid: TENANT_ID,
        aud: TOKEN_EXCHANGE_URI,
        oid,
        scp: 'access_as_user',
        iat: nowSec - 5,
        nbf: nowSec - 5,
        exp: nowSec + 1800,
      },
      entraKey,
    );

    // 1. User Rahul sends first Teams message without cached token -> triggers silent OAuthCard challenge.
    const msgResp = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${botBearer}` },
      body: JSON.stringify({
        type: 'message',
        id: 'm-1',
        channelId: 'msteams',
        serviceUrl: serviceBase,
        text: '<at>Matrix3D Tally</at> Generate P&L',
        from: { id: '29:rahul', name: 'Rahul Porel' },
        recipient: { id: '28:bot' },
        conversation: { id: 'conv-rahul' },
        channelData: { tenant: { id: TENANT_ID } },
      }),
    });
    assert.equal(msgResp.status, 202);
    await httpApp.waitForTeamsIdle();

    assert.equal(postedReplies.length, 1);
    assert.equal(postedReplies[0]!.body.attachments[0].contentType, 'application/vnd.microsoft.card.oauth');
    assert.equal(postedReplies[0]!.body.attachments[0].content.tokenExchangeResource.uri, TOKEN_EXCHANGE_URI);

    // 2. Teams silently fires signin/tokenExchange with Rahul's SSO JWT -> replays pending turn automatically.
    const rahulSso = makeUserSso('oid-rahul');
    const invokeResp = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${botBearer}` },
      body: JSON.stringify({
        type: 'invoke',
        id: 'inv-1',
        name: 'signin/tokenExchange',
        channelId: 'msteams',
        serviceUrl: serviceBase,
        from: { id: '29:rahul' },
        recipient: { id: '28:bot' },
        conversation: { id: 'conv-rahul' },
        channelData: { tenant: { id: TENANT_ID } },
        value: {
          id: 'ex-id-1',
          connectionName: 'Matrix3DTeamsSSO',
          token: rahulSso,
        },
      }),
    });
    assert.equal(invokeResp.status, 200);
    await httpApp.waitForTeamsIdle();

    assert.equal(postedReplies.length, 2);
    const finalReply = postedReplies[1]!.body;
    // Verify 2nd workbook call in the same turn was blocked in code!
    assert.match(finalReply.text, /Only one Excel\/PDF report may be generated per turn/);
    // Verify Adaptive Card contains both Excel and PDF download buttons pointing to our origin.
    const cardAttachment = finalReply.attachments?.[0];
    assert.equal(cardAttachment?.contentType, 'application/vnd.microsoft.card.adaptive');
    const excelUrl = cardAttachment.content.actions[0].url as string;
    const pdfUrl = cardAttachment.content.actions[1].url as string;
    assert.ok(excelUrl.startsWith(`${base}/reports/`));
    assert.ok(pdfUrl.endsWith('?format=pdf'));

    // 3. Owner Rahul downloads both Excel & PDF with Rahul's OBO token, while Ravindra gets HTTP 403!
    const rahulObo = await entraObo.exchangeSsoToken(rahulSso);
    assert.equal(rahulObo.ok, true);
    const dlExcel = await fetch(excelUrl, {
      headers: { Authorization: `Bearer ${rahulObo.ok ? rahulObo.accessToken : ''}` },
    });
    assert.equal(dlExcel.status, 200);
    const xlsxSheet = readXlsx(Buffer.from(await dlExcel.arrayBuffer()), 'P&L Statement');
    assert.ok(xlsxSheet.rows.length > 3);

    const dlPdf = await fetch(pdfUrl, {
      headers: { Authorization: `Bearer ${rahulObo.ok ? rahulObo.accessToken : ''}` },
    });
    assert.equal(dlPdf.status, 200);
    const pdfText = Buffer.from(await dlPdf.arrayBuffer()).toString('latin1');
    assert.ok(pdfText.startsWith('%PDF-1.4'));

    const ravindraObo = await entraObo.exchangeSsoToken(makeUserSso('oid-ravindra'));
    assert.equal(ravindraObo.ok, true);
    const ravindraSteal = await fetch(excelUrl, {
      headers: { Authorization: `Bearer ${ravindraObo.ok ? ravindraObo.accessToken : ''}` },
    });
    assert.equal(ravindraSteal.status, 403);

    // 4. Ravindra (already cached in Token Service) asks for companies -> sees ONLY 'Secret Co', never 'Matrix (Working 2025-26)'!
    cachedBotUserTokens.set('29:ravindra', makeUserSso('oid-ravindra'));
    const ravMsg = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${botBearer}` },
      body: JSON.stringify({
        type: 'message',
        id: 'm-2',
        channelId: 'msteams',
        serviceUrl: serviceBase,
        text: 'My companies',
        from: { id: '29:ravindra', name: 'Ravindra Yadav' },
        recipient: { id: '28:bot' },
        conversation: { id: 'conv-ravindra' },
        channelData: { tenant: { id: TENANT_ID } },
      }),
    });
    assert.equal(ravMsg.status, 202);
    await httpApp.waitForTeamsIdle();

    const ravReplyText = postedReplies[2]!.body.text as string;
    assert.match(ravReplyText, /Secret Co/);
    assert.equal(ravReplyText.includes('Matrix (Working 2025-26)'), false);

    // 5. Disabled teamsBot keeps POST /api/messages unmounted (returns 404).
    const disabledTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-teams-disabled-'));
    const disabledApp = createHttpApp({
      authMode: 'entra-jwt',
      mcpProfile: 'review-readonly',
      entraVerifier,
      accessPolicy: policy,
      mcpDomain: base,
      stateDir: disabledTempDir,
    });
    const disabledSrv = http.createServer(disabledApp.app);
    await new Promise<void>(resolve => disabledSrv.listen(0, '127.0.0.1', resolve));
    try {
      const disabledPort = (disabledSrv.address() as { port: number }).port;
      const disabledRes = await fetch(`http://127.0.0.1:${disabledPort}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(disabledRes.status, 404);
    } finally {
      disabledApp.close();
      disabledSrv.closeAllConnections();
      await new Promise<void>(resolve => disabledSrv.close(() => resolve()));
      fs.rmSync(disabledTempDir, { recursive: true, force: true });
    }
  } finally {
    httpApp?.close();
    if (appServer) {
      appServer.closeAllConnections();
      await new Promise<void>(resolve => appServer!.close(() => resolve()));
    }
    await fakeTally.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
