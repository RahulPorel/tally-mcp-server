# Engineering Session Handoff — Staging Rollout, Teams SSO / OBO & Track A Production Plan

> **Captured:** 2026-12-19 (`IST`)  
> **Purpose:** Clean, secret-free engineering handoff summarizing what has been built, verified on Staging vs mocked locally, architectural/security discoveries, and the pending **Track A RBAC & Agent Store Plan** so another AI agent can continue seamlessly.  
> **Security Rule:** Passwords, client secrets, API keys, and raw company financial payloads from chat are intentionally **redacted** per [AGENTS.md](../AGENTS.md). Distinguish **Observed in Code / Tests** from **User-Reported Staging Behavior** and **`UNVERIFIED` Assumptions**.

---

## 1. Repository & Operating Rules (Must Read First)

- **Sole Codebase Mandate:** Keep all application functionality in this repository ([MODULAR_CLAUDALLY_PLAN.md](architecture/MODULAR_CLAUDALLY_PLAN.md), [DECISIONS.md](architecture/DECISIONS.md) D01). Do not run a second backend.
- **Read-Only & Compliance Guardrails:** No financial writes, raw model-authored XML, arbitrary SQL, GUI automation, or automatic Tally restarts. Preserve `AGPL-3.0-or-later` [LICENSE](../LICENSE) and non-removable attribution in [NOTICE](../NOTICE) (D02 — commercial distribution to client companies requires legal/licensing sign-off).
- **Network Guard Test (`src/outbound-network-guard.test.mts`):** Runtime `.mts` files under `src/` must **never** call bare `fetch(...)` directly (always inject `this.fetchImpl = options.fetchImpl ?? fetch`) and must not use `http.request` / `https.request` outside `src/tally.mts`.

---

## 2. Staging Environment & Verified Baseline (User-Reported + Local Code)

| Component | Staging Configuration / Status (Secrets Redacted) |
|---|---|
| **Public Domain & Edge TLS** | `https://tally.rahulporel.com` via Cloudflare DNS → Caddy Windows service (`v2.11.9`) on `:443`. Allows `/mcp`, `/mcp/*`, `/.well-known/oauth-protected-resource*`, `/reports/*` (and optional `POST /api/messages` in [Caddyfile.example](../scripts/deploy/Caddyfile.example)); returns `404` for `/` and `/status`. Ports `3000` and `9000` blocked externally (verified `TcpTestSucceeded: False` from client PC). |
| **Staging Windows VM** | Host `104.211.88.161` (`adminuser`), Node `v26.15.0`, Microsoft Visual C++ 2015–2022 Redistributable (x64) installed for `@duckdb/node-api`. NSSM services: `Matrix3D-Tally-MCP` (`127.0.0.1:3000`) & `Matrix3D-Caddy`. Install path: `C:\Apps\Matrix3D-Tally-MCP\current`; state/config path: `C:\ProgramData\Matrix3D-Tally-MCP\.env`. |
| **TallyPrime on VM** | Educational Mode instance listening locally on `127.0.0.1:9000`. User screenshot of production/gold Tally (`TallyPrime Edit Log GOLD`, company `Matrix3D Infocom Private Ltd. (Working 2025-26)`) showed `Security List` roles (`Access`, `Anita`, `Anuja`, `Asif`, `Data Entry`, `Kiran`, `Mx`, `Outlook`, `Owner`, `Sandhya`, `Tally.NET Auditor`, `Tally.NET Owner`, `Tally.NET User`, `User`, `View`) and users (`Mx`, `info@matrix3d.com`, `accounts@matrix3d.com`, `view`, `store`, `Shahista`, `Kiran`, `Anita`, `Anuja`) with Browser/Remote Access and Local TDL set to `No`. |
| **Microsoft Entra App #1 (`Tally-MCP-Staging`)** | Application (client) ID: `5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`, Tenant ID: `48af3af8-817e-42f2-b1e6-a7407e682b7e`, Application ID URI: `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`, scope: `Tally.Read`. Client secrets stay strictly in VM `.env`. |
| **Live Copilot Studio Behavior (User-Reported)** | Initial smoke tests returned loaded companies, ledger lists, P&L Excel workbooks, and read-only enforcement. Issues surfaced: (1) Copilot Studio Agent Flows hit `"You've reached your credit limit"`; (2) Under `End user credentials`, new teammates (`Ravindra Yadav`) see `"Open connection manager"` once in Teams; (3) In Copilot Studio `Security -> Authentication`, `No authentication` and `Authenticate manually` appear disabled/greyed out while `Authenticate with Microsoft` is active (typically locked when `Teams and Microsoft 365 Copilot` channel is attached, or by Power Platform admin policy). |

---

## 3. Code & Documentation Built During This Session (Local Repo)

### 3.1 Core Reporting, Reliability & Direct Entra Browser Downloads
- **`src/pdf-writer.mts`:** Zero-dependency PDF 1.4 (`zlib` compressed) workbook renderer (`buildWorkbookPdf`), formatting Indian numbers, `Rs.` text safely, table header repeats, and page bounds.
- **`src/auth/entra-browser.mts`:** `EntraBrowserAuth` OAuth 2.0 Authorization Code + `S256` PKCE flow (`/reports/auth/login`, `/reports/auth/callback`) binding signed `HttpOnly; SameSite=Lax` cookie (`tally_report_session`) to `{ objectId, tenantId }`. Removed dependency on Copilot Studio Power Automate flows.
- **`src/tally.mts`:** Added FIFO XML slot queue `withTallyXmlSlot()` (`TALLY_XML_MAX_CONCURRENT=1`, `TALLY_XML_MAX_QUEUE=64`) to protect single-threaded `tally.exe` from crashing under concurrent multi-user queries.
- **`src/reports/table-export.mts`:** Added 3-sheet `bills-outstanding` Debtors/Creditors Ageing export (`Party-wise Ageing`, `Bill-wise Ageing` with `0-30 Days`, `31-60 Days`, `61-90 Days`, `Above 90 Days`, and `Metadata`).

### 3.2 Teams SSO + Entra OBO Engine (Approach A — Opt-In, Default `false`)
- **Modules added:**
  - [entra-obo.mts](../src/auth/entra-obo.mts): `EntraOboClient`, `resolveApiResourceScopes` (per-user `(tenantId, oid)` isolated OBO cache + consent error propagation).
  - [bot-auth.mts](../src/teams/bot-auth.mts): `BotFrameworkAuth`, `isAllowedServiceUrl`, `validateTeamsActivity`.
  - [token-client.mts](../src/teams/token-client.mts): `BotFrameworkClient`, `extractTokenExchangeInvoke`, `buildOAuthPromptAttachment`.
  - [azure-openai.mts](../src/teams/azure-openai.mts): `AzureOpenAiClient` tool-calling client (`fetchImpl`-injected).
  - [cards.mts](../src/teams/cards.mts): `TEAMS_SYSTEM_INSTRUCTIONS`, `parseReportToolOutput`, `buildReportAdaptiveCard` (`Action.OpenUrl` Excel & PDF buttons).
  - [mcp-bridge.mts](../src/teams/mcp-bridge.mts): `LoopbackMcpBridge` running real `EntraJwtVerifier.verifyToken` + `InMemoryTransport` MCP SDK calls inside `runWithMcpContext`.
  - [orchestrator.mts](../src/teams/orchestrator.mts): `TeamsOrchestrator` enforcing `<= 1` workbook call per turn & isolated `(tenantId, oid, conversationId)` sliding history.
  - [handler.mts](../src/teams/handler.mts): `createTeamsBotHandler` handling async `202`, `signin/tokenExchange` (`412` fallback), `signin/verifyState`, and pending-turn replay.
- **Wiring & Templates:** Updated [http-app.mts](../src/http-app.mts) (`POST /api/messages` only when `authMode === 'entra-jwt'` and `teamsBot` configured), [server.mts](../src/server.mts) (fail-closed `ENABLE_TEAMS_BOT` checks), [.env.example](../.env.example), [Caddyfile.example](../scripts/deploy/Caddyfile.example), [package-release.ps1](../scripts/deploy/package-release.ps1), and [manifest.json](../deploy/teams-app/manifest.json).

### 3.3 Guides & Plans Added in `docs/`
- [TEAMS_SSO_OBO_PLAN.md](architecture/TEAMS_SSO_OBO_PLAN.md) — Architecture comparing Approach A (Teams Bot + OBO + Azure OpenAI) vs Approach B (Copilot Studio Topics + HTTP Request).
- [TEAMS_SSO_STEP_BY_STEP.md](deployment/TEAMS_SSO_STEP_BY_STEP.md) — Click-by-click Azure/Entra/VM setup guide for Approach A (`UNVERIFIED` live).
- [COPILOT_INSTRUCTIONS.md](deployment/COPILOT_INSTRUCTIONS.md) — System prompt, Greeting/Conversation Start config, and Starter Prompts for Copilot Studio.
- [USER_PROMPT_GUIDE.md](USER_PROMPT_GUIDE.md) — Shareable end-user prompt catalog across all 26 `REVIEW_READONLY_TOOLS` features (company-agnostic).

### 3.4 Latest Verified Local Checks (After Last Code Edit)
- `node .\node_modules\typescript\bin\tsc`: exited `0`.
- `node --test` across 12 suites (`teams-sso-obo`, `pdf-and-entra-browser`, `entra-auth`, `reports-http-mcp`, `reports-calculators`, `xlsx-writer`, `http-auth`, `outbound-network-guard`, `attribution`, `state-dir`, `readonly-mode`, `mcp-security-guards`): **`82/82` passed**, `0` failed, `0` skipped (mocked Entra/Bot JWKS + `startFakeTally`).
- `node .\scripts\check-collapsed-paths.mjs`: exited `0` (`220` files scanned).
- Release archive rebuilt: `dist-release/Matrix3D-Tally-MCP-0.11.5.zip` (`0.61 MB`, SHA-256 `c97ff4d377cd799dd16acd6b46bd46a2a30fa7f93bf837c8ef487a9cf1a243a`, `141` entries, `0` leaked `.env`/`.test.`/`testkit` files).
- **VM sync status:** Deployment of the latest `c97ff4d3...` ZIP onto Staging VM `104.211.88.161` is **`UNVERIFIED`**.

---

## 4. Key Architecture, Licensing, RBAC & Billing Decisions Reached

1. **Distribution Track Chosen by User:** **Track A** (isolated single-tenant stack per customer company, published privately via Teams Admin Center → **Apps → Built for your org** / M365 **Built by your org**, **not** multi-tenant public Microsoft Marketplace SaaS yet).
2. **Copilot Credits & AI Cost Model (from Microsoft Learn):**
   - Copilot Studio deducts pooled **Copilot Credits**: `Classic answer = 1`, `Generative answer = 2`, `Agent action / MCP tool call = 5`, `Tenant graph grounding = 10` (monitored in Power Platform Admin Center / M365 Cost Management).
   - Custom Teams Bot (`Option A`) consumes Azure OpenAI input/output tokens + Azure Bot channel instead of Copilot Credits.
3. **Critical Tally XML Security & RBAC Findings:**
   - **No employee Tally logins or passwords in chat/server:** Employees must never type Tally passwords into Teams/Copilot (leaks secrets in chat logs/LLM context). Employee emails (`rahul.porel@matrix3d.com`) do **not** need to exist inside TallyPrime; `Tally.NET` emails (`info@matrix3d.com`, `accounts@matrix3d.com`) rely on Tally cloud auth and cannot be impersonated over offline port `9000` XML.
   - **Tally XML Tag Bug Identified:** [tally.mts](../src/tally.mts#L217-L222) currently injects `<SVCOMPANYUSER>` / `<SVCOMPANYPASSWORD>` instead of Tally's standard `<SVUSERNAME>` / `<SVPASSWORD>` inside `<STATICVARIABLES>`.
   - **Current RBAC Gap in [policy.mts](../src/auth/policy.mts):** Today's `AccessPolicy` restricts **which company** a verified Entra principal (`oid`, `roles`, `groups`) can access, **but** once inside an allowed company, every user gets all 26 `REVIEW_READONLY_TOOLS`. There is **no role-based tool, report-template, receivable/payable nature, or ledger-group restriction** yet.
   - **Agreed RBAC Model:** Define custom **Entra App Roles** on the **`Tally-MCP` App Registration** (matching Tally's `Security List` role names like `Tally.Owner`, `Tally.View`, `Tally.Access`, `Tally.GST`), assign employees by email in Entra Enterprise Apps (`claims.roles` already parsed into `principal.roles` by [entra.mts](../src/auth/entra.mts#L296)), and enforce fine-grained permissions inside `AccessPolicy` v2 + dedicated Read-Only Tally service credential(s).

---

## 5. Pending Implementation Plan (Awaiting User Confirmation Before Execution)

No code has been written yet for the Track A RBAC upgrade or Copilot Studio `Option B` bridge. Any next agent should ask the user to confirm the **3 Open Questions** below before editing code:

### Open Questions to Confirm With User
1. **Zero-Prompt Channel Path for "Built for your org" (`Option A` vs `Option B`):**
   - **Option A (`ENABLE_TEAMS_BOT=true`, already coded):** Upload custom Teams app ZIP (`Matrix3D-Tally-Teams.zip`) in Teams Admin Center (`Built for your org`). Zero `Open connection manager`, independent of Power Platform admin locks; requires Entra App #2 + Azure Bot (`F0`/Single Tenant) + Azure OpenAI/Foundry.
   - **Option B (`POST /api/copilot/tool` — not yet built):** Stay inside Copilot Studio (`Built for your org` Teams channel, zero Azure Bot/Azure OpenAI) using `Authenticate manually` (`System.User.AccessToken`) + Topic `Send HTTP request`. **Blocked unless** the tenant's Power Platform environment unlocks `Authenticate manually` when Teams/M365 Copilot channel is detached.
2. **Default RBAC Role Presets & Ledger Exclusions:** Exact role matrix to ship (e.g. `Owner` = full 26 read tools; `Accounts/GST` = Trial Balance + GST + Ledgers without Investment/Director Capital; `Sales/Access` = `bills-outstanding` `receivable` + `service_billing` + `party-details` `debtors` only, blocking P&L/Expenses/Salaries).
3. **Customer VM Ingress Method:** Caddy HTTPS `:443` + subdomain (current) vs adding outbound tunnel support (`cloudflared`) so customer IT avoids opening inbound firewall port `443`.

### Planned Code Work Once Approved (Not Yet Implemented)
1. **Extend `AccessPolicy` v2 ([context.mts](../src/auth/context.mts), [policy.mts](../src/auth/policy.mts)):** Backwards-compatible `auth-policy.json` schema adding `allowedTools`/`deniedTools`, `allowedReportTypes`/`deniedReportTypes`, `billNatures`, `partyTypes`, `excludedGroups`, and case-insensitive role matching.
2. **Enforce RBAC in Tool Discovery, Execution & Calculators ([mcp.mts](../src/mcp.mts), [mcp-tools.mts](../src/reports/mcp-tools.mts), [mcp-bridge.mts](../src/teams/mcp-bridge.mts)):** Filter `tools/list` and template catalogs per principal, redact `excludedGroups` rows before DuckDB (`cacheTable`), chat, or Excel/PDF output, and fail closed when partial group redaction would distort P&L/Expense totals.
3. **Standardize Tally XML Security Tags ([tally.mts](../src/tally.mts)):** Emit `<SVUSERNAME>` / `<SVPASSWORD>` cleanly and validate live on TallyPrime GOLD whether custom TDL `<COLLECTION>` exports honor Tally Security List rules (`UNVERIFIED`).
4. **(Conditional — If Option B Chosen) Copilot REST Bridge:** Add `POST /api/copilot/tool` in [http-app.mts](../src/http-app.mts) forwarding authenticated `EntraJwtVerifier` callers straight through `LoopbackMcpBridge`.
5. **Track A Client Onboarding Kit (`docs/deployment/CLIENT_ONBOARDING_KIT.md`):** Entra role setup, non-admin Windows service ACLs, `Built for your org` packaging, and `AGPL-3.0-or-later` compliance sign-off ([VALIDATION_PLAN.md](deployment/VALIDATION_PLAN.md) `V01`–`V17`).
