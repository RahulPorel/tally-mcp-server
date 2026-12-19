# Microsoft Teams SSO + Entra OBO Bridge Architecture & Implementation Plan

> **Status:** Codebase modules implemented and verified locally (`Phase B–C`, zero external network, fake Entra + fake Tally); Cloud provisioning & live Teams/VM UAT (`Phase A`, `Phase D–E`) remain **`NOT AUTHORIZED / UNVERIFIED`**. Preserves single-codebase architecture ([MODULAR_CLAUDALLY_PLAN.md](MODULAR_CLAUDALLY_PLAN.md), [DECISIONS.md](DECISIONS.md) D01–D10) and read-only guarantees ([TALLY_MCP_SRS.md](../TALLY_MCP_SRS.md)). Do not modify production Tally, Entra, Azure resources, or VM configuration without explicit IT/finance approval and a documented change window.

---

## 1. Problem Statement & Validated Staging Evidence

During staging validation (`Tally-MCP-Staging` on `https://tally.rahulporel.com/mcp`, `AUTH_MODE=entra-jwt`, `MCP_PROFILE=review-readonly`), end-to-end Entra JWT verification, per-user `/reports/*` isolation, and Copilot Studio tool calls succeeded for the maker account. However, staging surfaced two production blockers in the Copilot Studio connector layer:

1. **Per-user Connection Manager friction in Teams:** Copilot Studio's `Add a Model Context Protocol server` connector uses Power Platform `OAuth 2.0 (Manual)` connections. Under **End user credentials**, every Matrix3D employee is prompted in Teams with `"Open connection manager to verify your credentials"` before sending their first query — and teammates must manually authorize the connection inside Copilot Studio's web portal.
2. **Why `Maker-provided credentials` is unacceptable:** Switching the Copilot Studio MCP action to `Maker-provided credentials` removes the prompt, **but** collapses every chatting employee into the maker's Entra `oid`. That violates backend authorization boundaries ([TO_BE.md](TO_BE.md)), corrupts `[audit]` subject attribution, breaks per-user company/tool policies (`auth-policy.json`), and routes every `/reports/*` download `ownerOid` to the maker instead of the requesting employee.
3. **Observed Copilot Studio capacity constraint:** Staging Agent Flow tests encountered `"You've reached your credit limit"`, limiting multi-step workflow automation inside Copilot Studio.

**Goal:** Deliver **zero-prompt Teams Single Sign-On (SSO)** so any authorized Matrix3D employee opens the Teams app and chats immediately, while every MCP tool call and Excel/PDF download executes under **that employee's real Entra ID (`oid`)** obtained via **Entra On-Behalf-Of (`OBO`)** token exchange.

---

## 2. Architectural Options Compared

| Dimension | Approach A (Recommended): Teams Bot + Entra OBO + LLM Host inside `Matrix3D-Tally-MCP` | Approach B (Fallback): Copilot Studio Teams SSO Topic + `/api/obo` REST Bridge |
|---|---|---|
| **Teams User Experience** | **True silent Teams SSO.** Opens straight to chat; one-time Teams consent if admin consent not pre-granted. Zero Connection Manager. | **Silent Teams SSO**, provided custom REST/Topic calls replace Copilot Studio's native MCP server connector. |
| **Employee Identity (`oid`)** | Verified Teams SSO token -> Entra `OBO` -> `Tally-MCP` Bearer JWT (`oid` preserved end-to-end). | Copilot `System.User.AccessToken` -> forwarded to `/api/obo` -> Entra `OBO` (`oid` preserved). |
| **MCP Protocol Usage** | Native `@modelcontextprotocol/sdk` client calling loopback `http://127.0.0.1:3000/mcp` (exact same protocol & `AccessPolicy`). | Bypasses Copilot native MCP connector (must expose 26 REST wrappers / Swagger actions in Topics). |
| **Orchestration & LLM** | Azure OpenAI / Microsoft Foundry model in Matrix3D Azure tenant + existing [COPILOT_INSTRUCTIONS.md](../deployment/COPILOT_INSTRUCTIONS.md) system prompt. | Built-in Copilot Studio LLM orchestrator (subject to Copilot Studio message/credit consumption). |
| **Rich Report Cards** | Native **Teams Adaptive Cards** with `Download Excel (.xlsx)` & `Download PDF (.pdf)` buttons + summary tables. | Markdown links / Adaptive Cards inside Copilot Studio Topics. |
| **Single-Codebase Fit (`D01`)** | Opt-in module inside this repo (`ENABLE_TEAMS_BOT=true`), served behind Caddy `/api/messages` on existing VM (or App Service). | Opt-in REST bridge inside this repo + large Copilot Studio Topic/Connector maintenance. |
| **New Azure Prerequisites** | 2nd Entra App (`Tally-Teams-Bot`), Azure Bot resource, Teams App Manifest, Azure OpenAI / Foundry deployment. | 2nd Entra App (Copilot custom auth), Azure Bot/Channel publishing, extensive Topic rewrite. |

> **Recommendation:** Standardize on **Approach A**. It eliminates Copilot Studio Connection Manager prompts **and** Copilot Studio Agent Flow credit bottlenecks, preserves native MCP `tools/list` / `tools/call` parity via `@modelcontextprotocol/sdk`, enforces deterministic turn/report budgets in TypeScript, and keeps 100% of execution inside Matrix3D's audited application boundary ([DECISIONS.md](DECISIONS.md) D01). Use **Approach B** only if Azure OpenAI / Microsoft Foundry provisioning is explicitly rejected by IT.

---

## 3. Target System Architecture (Approach A)

### 3.1 Component & Trust Boundary Diagram

```mermaid
flowchart TD
  E["Matrix3D Employee in Microsoft Teams"] -->|"1. Silent Teams SSO token: access_as_user"| T["Microsoft Teams & Azure Bot Service"]
  T -->|"2. HTTPS 443 POST /api/messages (Bot JWT + Teams SSO)"| C["Caddy Reverse Proxy on VM (TLS + Exact Path Allowlist)"]
  C -->|"3. HTTP 127.0.0.1:3000/api/messages"| B["Teams Bot & OBO Module (inside Matrix3D-Tally-MCP)"]
  B -->|"4. Verify Bot JWT & Teams SSO JWT, then Entra OBO (grant_type=jwt-bearer)"| EN["Microsoft Entra ID v2.0"]
  EN -->|"5. User-scoped OBO JWT: api://<TALLY_MCP_APP_ID>/Tally.Read (oid=Employee)"| B
  B -->|"6. Tool-calling prompt + allowed tools only"| AO["Azure OpenAI / Microsoft Foundry (Matrix3D Tenant)"]
  B -->|"7. Streamable HTTP 127.0.0.1:3000/mcp + Authorization: Bearer <OBO_JWT>"| M["Matrix3D-Tally-MCP Core (EntraJwtVerifier + AccessPolicy + FIFO Queue)"]
  M -->|"8. Fixed read-only Export XML (max 1 concurrent)"| TP["TallyPrime XML 127.0.0.1:9000"]
  E -->|"9. Click Excel / PDF button in Adaptive Card -> /reports/:id"| C
  C -->|"/reports/* + Entra Browser Cookie (ownerOid === Employee oid)"| M
```

### 3.2 End-to-End Request & OBO Sequence

```mermaid
sequenceDiagram
  autonumber
  participant U as Employee (Teams)
  participant AB as Azure Bot Service
  participant C as Caddy (:443)
  participant BOT as Teams Module (/api/messages)
  participant ENTRA as Microsoft Entra v2
  participant LLM as Azure OpenAI / Foundry
  participant MCP as MCP Core (/mcp on 127.0.0.1:3000)

  U->>AB: Sends message ("Give me Debtors Ageing")
  AB->>C: POST /api/messages (Bot Framework Bearer JWT)
  C->>BOT: Forward POST /api/messages
  BOT->>BOT: Verify Bot JWT, channel=msteams, tenantId, serviceUrl
  BOT->>AB: Invoke OAuth/SSO token check (or signin/tokenExchange)
  AB-->>BOT: Employee Teams SSO token (aud=api://botid-<BOT_APP_ID>)
  BOT->>ENTRA: POST /oauth2/v2.0/token (grant_type=jwt-bearer, requested_token_use=on_behalf_of)
  ENTRA-->>BOT: OBO Access Token (aud=Tally-MCP, scp=Tally.Read, oid=Employee)
  BOT->>MCP: POST /mcp initialize + tools/list (Bearer OBO JWT)
  MCP-->>BOT: Authorized read-only tools for Employee policy
  BOT->>LLM: System prompt + conversation + authorized tool schemas
  LLM-->>BOT: Tool calls (e.g. bills-outstanding -> export-table-to-excel)
  BOT->>MCP: POST /mcp tools/call (Bearer OBO JWT)
  MCP-->>BOT: Structured JSON + report downloadUrl / pdfDownloadUrl (ownerOid=Employee)
  BOT->>LLM: Tool result (truncated/bounded)
  LLM-->>BOT: Structured summary & Markdown tables
  BOT->>AB: Reply with Markdown + Adaptive Card (Excel & PDF buttons)
  AB-->>U: Renders card natively in Teams chat
```

---

## 4. Entra ID, Azure Bot & Teams Prerequisites (IT Action Items)

All Azure/Entra work requires Identity Admin (`aniket.sawant@matrix3d.com` / IT) approval under a documented change window ([PREREQUISITES.md](../deployment/PREREQUISITES.md)). **Never commit client secrets or keys into Git or docs.**

### 4.1 New Entra App Registration #2: `Tally-Teams-Bot`

| Setting | Target Value |
|---|---|
| **Display Name** | `Tally-Teams-Bot-Staging` (later `Tally-Teams-Bot-Prod`) |
| **Supported Account Types** | Accounts in this organizational directory only (Matrix3D single tenant `48af3af8-817e-42f2-b1e6-a7407e682b7e`) |
| **Authentication -> Web Redirect URI** | `https://token.botframework.com/.auth/web/redirect` *(Required by Bot Framework Token Service)* |
| **Manifest -> requestedAccessTokenVersion** | `2` *(Must emit Entra v2.0 tokens for `ssoVerifier`)* |
| **Expose an API -> Application ID URI** | `api://botid-<BOT_APP_ID>` *(Required `botid-` format for Teams SSO)* |
| **Expose an API -> Scope** | `access_as_user` (Enabled, Consent: Admins and users) |
| **Authorized Client Applications** | `1fec8e78-0432-4aaf-bb5b-5a9951761b21` (Teams Desktop/Mobile) and `5e3ce6c0-2b1f-4285-8d4b-75ee78787346` (Teams Web), authorized for `access_as_user` |
| **API Permissions** | `Tally-MCP-Staging` (`5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`) -> Delegated `Tally.Read` + **Grant admin consent for Matrix3D** |
| **Client Credential** | Secret or Certificate stored only in server `.env` / Azure Key Vault / DPAPI (`TEAMS_BOT_APP_SECRET`) |

### 4.2 Update Existing Entra App Registration #1: `Tally-MCP-Staging` (`5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`)

1. Open **Expose an API -> Authorized client applications -> + Add a client application**.
2. Add `<BOT_APP_ID>` and check `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read`.
   - *Effect:* Entra OBO exchanges from `Tally-Teams-Bot` to `Tally-MCP` succeed silently with zero secondary consent prompt.
3. Keep the existing Web redirect URI `https://tally.rahulporel.com/reports/auth/callback` so clicking Excel/PDF download buttons in Teams still sets `tally_report_session` seamlessly via `EntraBrowserAuth` (`src/auth/entra-browser.mts`).

### 4.3 Azure Bot Resource & OAuth Connection

1. Provision an **Azure Bot** in Matrix3D's Azure subscription:
   - **Type of App:** Single Tenant
   - **App ID:** `<BOT_APP_ID>` (`Tally-Teams-Bot`)
   - **Messaging Endpoint:** `https://tally.rahulporel.com/api/messages`
2. Under **Channels**, enable **Microsoft Teams** (Commercial).
3. Under **Configuration -> OAuth Connection Settings**, add:
   - **Name:** `Matrix3DTeamsSSO`
   - **Service Provider:** `Azure Active Directory v2`
   - **Client ID / Secret:** `<BOT_APP_ID>` / `<BOT_CLIENT_SECRET>`
   - **Token Exchange URL:** `api://botid-<BOT_APP_ID>`
   - **Tenant ID:** `48af3af8-817e-42f2-b1e6-a7407e682b7e`
   - **Scopes:** `api://botid-<BOT_APP_ID>/access_as_user`

### 4.4 Azure OpenAI / Microsoft Foundry (Approach A Only)

- Deploy a tool-calling chat model (e.g., GPT-4o / GPT-4.1 family) inside Matrix3D's Azure subscription so no financial prompts or Tally summaries leave Matrix3D's enterprise compliance boundary.
- Export `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, and `AZURE_OPENAI_API_VERSION` (plus `AZURE_OPENAI_API_KEY` or Azure AD token credential) in VM runtime config only.

### 4.5 Teams App Manifest (`teams-app/manifest.json`)

Create a template Teams app package in `deploy/teams-app/` (placeholder IDs only — never commit real client secrets):
- `bots[0].botId`: `<BOT_APP_ID>`, `scopes: ["personal"]`
- `webApplicationInfo`: `{ "id": "<BOT_APP_ID>", "resource": "api://botid-<BOT_APP_ID>" }`
- `validDomains`: `["tally.rahulporel.com", "token.botframework.com"]`
- Upload to Microsoft Teams Admin Center (**Manage apps -> Upload new app**) and assign via App Permission Policy to pilot/finance users.

---

## 5. Codebase Architecture & Module Design (`Matrix3D-Tally-MCP`)

All new backend code stays inside `src/` in this single repository ([MODULAR_CLAUDALLY_PLAN.md](MODULAR_CLAUDALLY_PLAN.md)), gated off by default unless `ENABLE_TEAMS_BOT=true`.

### 5.1 Proposed Modules

| File | Responsibility | Reuse & Guardrails |
|---|---|---|
| `src/auth/entra-obo.mts` | Exchanges verified Teams SSO user token (`api://botid-<BOT_APP_ID>`) via Entra `/oauth2/v2.0/token` (`requested_token_use=on_behalf_of`) for `Tally.Read` OBO JWT. | Validates inbound SSO token via `EntraJwtVerifier`-compatible `node:crypto` JWKS check; in-memory LRU cache keyed strictly by `(tenantId, oid)` with expiry safety margin (`-120s`); uses `this.fetchImpl` (`options.fetchImpl ?? fetch`) to pass `src/outbound-network-guard.test.mts`. |
| `src/teams/bot-auth.mts` | Validates incoming `POST /api/messages` Bot Framework Bearer JWTs & `serviceUrl` host allowlist (`*.botframework.com`, `*.trafficmanager.net`), plus `channelId === 'msteams'` & `tenantId` match. | Fail-closed; never trusts unverified `from.aadObjectId` or display name fields as identity. |
| `src/teams/token-client.mts` | Interacts with Bot Framework User Token REST API (`token.botframework.com`) and handles `signin/tokenExchange` invoke responses + Teams OAuth fallback card if consent hasn't propagated yet. | Uses injected `this.fetchImpl` (`outbound-network-guard` compliant); never logs user tokens or secrets. |
| `src/teams/mcp-bridge.mts` | Calls loopback `http://127.0.0.1:${PORT}/mcp` using existing `@modelcontextprotocol/sdk` (`StreamableHTTPClientTransport`) with `Authorization: Bearer <OBO_TALLY_JWT>`. | Enforces exact same `REVIEW_READONLY_TOOLS`, `AccessPolicy`, `ownerOid`, and `withTallyXmlSlot()` FIFO Tally queue as Copilot Studio. Zero duplicated business logic. |
| `src/teams/orchestrator.mts` | Bounded multi-turn LLM tool loop (`AZURE_OPENAI_*`) seeded with `COPILOT_INSTRUCTIONS.md` policy + caller's `tools/list` result, short sliding conversation window (per `conversation.id` + `oid`), and code-level report throttle (`<= 1` workbook call per turn). | Rejects unrequested multi-report floods even if user asks `"generate all reports"`. Payload-free `[audit]` logging only. |
| `src/teams/cards.mts` | Converts structured report outputs (`downloadUrl`, `pdfDownloadUrl`, `summary`, `warnings`) into clean Teams Adaptive Cards alongside summary Markdown tables. | Zero reusable API keys or secrets in card URLs (`TO_BE.md` / `V10`). |
| `src/http-app.mts` & `src/server.mts` | Registers `POST /api/messages` cleanly when `ENABLE_TEAMS_BOT=true`; validates required `TEAMS_BOT_*` + `AZURE_OPENAI_*` env vars at startup (fail-closed if incomplete). | Keeps `AUTH_MODE=entra-jwt` behavior 100% unchanged when `ENABLE_TEAMS_BOT=false` (default). |

### 5.2 Outbound Network & Test Guard Compliance

- `src/outbound-network-guard.test.mts` statically forbids bare `fetch(` calls and forbids `http.request`/`https.request` outside `src/tally.mts`.
- Every outbound client (`src/auth/entra-obo.mts`, `src/teams/token-client.mts`, Bot Framework OpenID/JWKS verifier, and Azure OpenAI client) **must** accept `fetchImpl?: typeof fetch` in its constructor options (`this.fetchImpl = options.fetchImpl ?? fetch`) and call `this.fetchImpl(...)`, matching `src/auth/entra.mts` and `src/auth/entra-browser.mts`.

### 5.3 Caddy Reverse Proxy Update

Update [scripts/deploy/Caddyfile.example](../../scripts/deploy/Caddyfile.example) to allow `POST /api/messages` on TLS `:443` -> `127.0.0.1:3000` (while continuing to return `404` for `/`, `/status`, and unknown routes, and keeping `:3000` and `:9000` loopback-only):

```caddyfile
@teams_bot_routes {
	method POST
	path /api/messages
}
handle @teams_bot_routes {
	reverse_proxy 127.0.0.1:3000 {
		header_up Host {host}
	}
}
```

### 5.4 Environment Configuration Additions (`.env.example`)

Keep disabled by default (`ENABLE_TEAMS_BOT=false`) so existing MCP-only deployments require zero changes:

```dotenv
ENABLE_TEAMS_BOT=false
TEAMS_BOT_APP_ID=
TEAMS_BOT_APP_SECRET=
TEAMS_BOT_OAUTH_CONNECTION_NAME=Matrix3DTeamsSSO
TEAMS_BOT_TOKEN_EXCHANGE_URI=api://botid-
AZURE_OPENAI_ENDPOINT=
AZURE_OPENAI_DEPLOYMENT=
AZURE_OPENAI_API_VERSION=2024-10-21
AZURE_OPENAI_API_KEY=
```

*(Note: Package selection for Bot Framework messaging — whether Microsoft 365 Agents SDK `@microsoft/agents-hosting` or our minimal signed-JWT + Bot Framework REST adapter built directly on `node:crypto` + `express` — will be evaluated with dependency/license review (`V01`) at the start of Phase B before adding any dependency to `package.json`.)*

---

## 6. Phased Delivery Backlog & Timeline

### Phase A — Cloud & Identity Prerequisites (IT / Entra Approval) — `NOT AUTHORIZED / UNVERIFIED`
- Confirm Architecture Choice (**Approach A** vs **Approach B**) and confirm **Azure OpenAI / Microsoft Foundry** + **Azure Bot** availability in Matrix3D's Azure tenant.
- IT (`aniket.sawant@matrix3d.com`) provisions `Tally-Teams-Bot-Staging`, updates `Tally-MCP-Staging` `Authorized client applications`, creates Azure Bot + `Matrix3DTeamsSSO` OAuth connection, and creates Azure OpenAI deployment.

### Phase B — Entra OBO & Bot JWT Verifier (Local TDD, Fake Entra/JWKS) — `LOCAL CODE & MOCKED TESTS IMPLEMENTED` (live Entra `UNVERIFIED`)
- Implemented `src/auth/entra-obo.mts` (inbound SSO verification + OBO token exchange + `(tenantId, oid)` isolated cache + negative tests: wrong tenant, wrong audience, expired SSO token, cross-user cache isolation, `interaction_required` propagation).
- Implemented `src/teams/bot-auth.mts` (Bot Framework JWT & `serviceUrl` verification + spoofed tenant/untrusted `serviceUrl` rejection tests).
- Verified TypeScript build and `src/outbound-network-guard.test.mts` with zero new external npm dependencies added (`package.json` unchanged).

### Phase C — Teams Orchestrator, Loopback MCP Bridge & Adaptive Cards (Local Fake Tally) — `LOCAL CODE & MOCKED TESTS IMPLEMENTED` (live Azure/Teams `UNVERIFIED`)
- Implemented `src/teams/token-client.mts`, `src/teams/azure-openai.mts`, `src/teams/mcp-bridge.mts` (Entra-verified `InMemoryTransport` MCP SDK calls using `EntraJwtVerifier`, `AccessPolicy`, `ReportStore`), `src/teams/orchestrator.mts` (max-1 Excel/PDF call per turn, read-only prompt & tool schema filter), `src/teams/cards.mts`, and `src/teams/handler.mts`.
- Mounted `POST /api/messages` on `src/http-app.mts` gated behind `ENABLE_TEAMS_BOT=true` + fail-closed startup checks in `src/server.mts`.
- Verified end-to-end mocked suite (`src/teams-sso-obo.test.mts`) proving silent `signin/tokenExchange` pending-turn replay, Adaptive Card Excel/PDF links, `User A` vs `User B` RBAC + `/reports/*` `ownerOid` `403` isolation, and disabled-by-default `404` when `ENABLE_TEAMS_BOT` is off.

### Phase D — Teams Packaging, Caddy Routing & Staging VM Rollout — `TEMPLATES ADDED; STAGING DEPLOY UNVERIFIED`
- Created `deploy/teams-app/manifest.json` + [deploy/teams-app/README.md](../../deploy/teams-app/README.md), updated [scripts/deploy/Caddyfile.example](../../scripts/deploy/Caddyfile.example) (`POST /api/messages`), updated [.env.example](../../.env.example), and updated [scripts/deploy/package-release.ps1](../../scripts/deploy/package-release.ps1) (`zero-downtime coexistence`, `ENABLE_TEAMS_BOT=false` by default).
- Remaining after Phase A: provide `color.png` / `outline.png`, replace `<BOT_APP_ID>` placeholders, deploy updated release ZIP & `.env` on Staging VM, and sideload Teams app for pilot testers (`Rahul` + `Ravindra Yadav`).

### Phase E — Multi-User Acceptance Gates (`V12`–`V17` Extension) — `UNVERIFIED`
- **Silent SSO Gate (`V14a`):** Second employee (`Ravindra Yadav`) opens Matrix3D Tally Assistant in Teams and gets immediate reply to `"Hi"` with **zero Connection Manager prompt**.
- **Cross-User Isolation Gate (`V14b`):** Confirm `[audit]` logs distinct Entra `oid`s for User A vs User B, restricted company denial behaves accurately, and User B gets HTTP `403` attempting to download User A's report URL.
- **Workbook Download Gate (`V10`):** User A clicks **Download Excel (.xlsx)** and **Download PDF (.pdf)** from Teams Adaptive Card and receives verified files matching Tally data.
- **Stress & Recovery Gate (`V11`–`V12`):** Concurrent requests from User A + User B serialize cleanly through `withTallyXmlSlot()` without crashing TallyPrime; VM reboot / RDP disconnect keeps service & Caddy healthy.
- **Production Sign-Off (`V17`):** Explicit finance/IT release ticket before promoting from `Staging` to Production Tally VM.

---

## 7. Security Controls, Risks & Rollback

| Risk | Mitigation |
|---|---|
| **Token / Identity Confusion** | Never trust `activity.from.aadObjectId` from Bot Framework payload without verifying the signed Teams SSO token AND Entra OBO exchange result via `EntraJwtVerifier`. |
| **LLM Prompt Injection via Ledger Narrations** | Keep financial payloads strictly in `tool` role messages; system prompt forbids following narration instructions; `MCP_PROFILE=review-readonly` makes writes physically non-existent at the MCP server layer regardless of LLM output. |
| **Runaway LLM Loops / Tally Overload** | Hard cap tool iterations per Teams turn, hard cap `<= 1` Excel/PDF generation per turn in `orchestrator.mts`, and enforce existing `withTallyXmlSlot()` (`TALLY_XML_MAX_CONCURRENT=1`) on all Tally XML calls. |
| **Zero-Risk Rollback** | Because `/mcp` and `EntraBrowserAuth` remain untouched and `ENABLE_TEAMS_BOT` defaults to `false`, rolling back only requires setting `ENABLE_TEAMS_BOT=false`, restarting `Matrix3D-Tally-MCP`, and keeping the existing Copilot Studio channel active ([ROLLBACK.md](../deployment/ROLLBACK.md)). |
| **License & Attribution (`D02`)** | All Teams/OBO modules remain inside this `AGPL-3.0-or-later` repository preserving [LICENSE](../../LICENSE) and [NOTICE](../../NOTICE). Confirm commercial/internal distribution terms prior to general release. |
