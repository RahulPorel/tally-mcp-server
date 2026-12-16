# Software Requirements Specification (SRS): Matrix3D Tally MCP

**System Name:** Matrix3D Tally MCP (TallyPrime Model Context Protocol Server & Copilot Studio Integration)  
**Document Version:** 1.0  
**Date:** 2026-12-15  
**Scope:** End-to-End Architecture, Security, Authentication, Reporting, M365 Delivery, Hosting, and Execution Plan  
**License Governance:** `AGPL-3.0-or-later` (retain upstream `NOTICE` copyright and attribution to Jina Code Systems LLP; settlement/compliance review required before client distribution)

> **Status Legend Used Throughout This Document**
> - **`[IMPLEMENTED - PILOT]`**: Built and active in the current local `.env` sandbox configuration (`Copilot Sandbox Pvt Ltd` + TallyPrime EDU). Live cloud/Copilot end-to-end tests are marked **`UNVERIFIED`** unless directly executed after the latest edit.
> - **`[IMPLEMENTED - PHASE 1 LOCAL]`**: Built into the codebase (`AUTH_MODE=entra-jwt`, `MCP_PROFILE=review-readonly`, principal-bound sessions/downloads, company RBAC policy) and verified locally using synthetic JWKS + fake Tally (`src/entra-auth.test.mts`). Live Azure Entra ID & Copilot Studio tests remain **`UNVERIFIED`**.
> - **`[PLANNED - TARGET]`**: Not yet implemented in code or provisioned in Azure/Windows/M365 (Phase 2 Agent Flow, Phase 3 Staging VM, Phase 4 Production).

---

## 1. Introduction

### 1.1 Purpose
This Software Requirements Specification (SRS) defines the functional, security, authentication, reporting, integration, and hosting requirements for **Tally MCP**—a read-only bridge connecting **TallyPrime** ERP to **Microsoft Copilot Studio** and **Microsoft 365 (Teams / Copilot Chat)**.

It establishes:
1. The exact end-to-end architecture and network trust boundaries.
2. How Microsoft Entra ID authentication, authorization, and session/report isolation operate.
3. All financial reporting capabilities (Excel `.xlsx` and planned Microsoft 365 in-chat `.xlsx` / `.pdf` delivery).
4. A phased execution plan moving safely from the current local sandbox pilot → dedicated Staging VM + sanitized company team UAT → approved Production deployment.

### 1.2 Intended Audience
- Engineering & implementation team maintaining this repository
- IT / Azure / Network & Security administrators provisioning the VM, Caddy ingress, DNS/TLS, and Entra ID registrations
- Finance & Accounts owners validating report formulas, Chart of Accounts mappings, and reconciliation accuracy

### 1.3 Scope & Guiding Principles
- **Single Application Codebase:** Developed and maintained strictly within this repository using administrator-controlled read-only modules/profiles (no secondary backend service).
- **Read-Only by Construction:** Tally MCP operates as a financial query and reporting system. Financial writes, arbitrary SQL (`query-database`), raw model-authored XML, UI/GUI automation, and automatic Tally restarts are prohibited in the production profile.
- **Backend Enforcement (Never Prompt-Only):** Prompts guide formatting and routing only. Identity verification, company access control, tool allowlists, and report download ownership must be enforced deterministically in backend code.

---

## 2. Overall Architecture & Connection Flow

### 2.1 End-to-End Target Topology `[PLANNED - TARGET]`

```mermaid
flowchart TD
  U["Finance / Management User (Teams / M365 Copilot)"] --> CS["Microsoft Copilot Studio Agent"]
  CS <-->|"OAuth 2.0 Manual / PKCE (User Sign-In)"| ENTRA["Microsoft Entra ID (Single Tenant)"]
  CS -->|"HTTPS :443 (/mcp + Entra User JWT)"| EDGE["Approved Company HTTPS Domain (DNS / Optional WAF)"]
  EDGE -->|"HTTPS :443"| CADDY["Caddy Reverse Proxy (Windows Server 2022 VM)"]
  CADDY -->|"HTTP 127.0.0.1:3000 (Allowlisted Routes Only)"| MCP["Tally MCP Native Windows Service (Node.js)"]
  MCP -->|"JWKS + JWT Verify (iss, tid, aud, exp, scp, oid)"| ENTRA
  MCP -->|"Policy Check (User -> Allowed Companies & Tools)"| ADAPTER["Fixed Read-Only Tally XML Adapter"]
  ADAPTER -->|"HTTP 127.0.0.1:9000 (UTF-16LE XML)"| TALLY["TallyPrime (Already Running, Approved Preloaded Company)"]
  ADAPTER --> RPT["Deterministic Report Calculator & OOXML Generator"]
  RPT -->|"Option A: User-Bound Download / Option B: M365 Agent Flow"| M365["OneDrive / SharePoint + Adaptive Card (.xlsx & .pdf)"]
```

### 2.2 Runtime Interaction Sequence `[PLANNED - TARGET]`

```mermaid
sequenceDiagram
  participant User as "Employee (Teams / M365)"
  participant CS as "Copilot Studio"
  participant Entra as "Microsoft Entra ID"
  participant Caddy as "Caddy (:443)"
  participant MCP as "Tally MCP (:3000)"
  participant Tally as "TallyPrime (:9000)"

  User->>CS: "Asks for P&L or M365 Quarterly Report"
  CS->>Entra: "OAuth 2.0 Authorization Code + PKCE (End-user credentials)"
  Entra-->>CS: "Issues RS256 v2 JWT (aud=api://<mcp-id>, scp=Tally.Read, oid=<user>)"
  CS->>Caddy: "POST /mcp (initialize) + Bearer <JWT>"
  Caddy->>MCP: "Forward to 127.0.0.1:3000 preserving Authorization & Host"
  MCP->>Entra: "Verify signature via cached JWKS + validate tenant/aud/scope"
  MCP-->>CS: "200 OK + subject-bound mcp-session-id"
  CS->>MCP: "POST /mcp tools/call (reportType, targetCompany, dates)"
  MCP->>MCP: "Revalidate JWT, session owner (oid), and company/tool allowlist"
  MCP->>Tally: "Fixed TDL XML Export (UTF-16LE HTTP 127.0.0.1:9000)"
  Tally-->>MCP: "XML financial/ledger data"
  MCP-->>CS: "KPI summary + authorized workbook URL (or M365 SharePoint card)"
  CS-->>User: "Formatted summary + 1-click Excel/PDF access"
```

### 2.3 Hosting Topologies & Live Accounts Safety

| Hosting Option | Traffic Path | Security & Operational Characteristics | Recommendation |
|---|---|---|---|
| **Pilot (Current)** `[IMPLEMENTED - PILOT]` | Copilot Studio → `https://tally.rahulporel.com` (Personal Cloudflare Tunnel) → `localhost:3000` → `localhost:9000` (Tally EDU) | Single shared `.env` `PASSWORD`; open developer terminal; third-party tunnel edge terminates TLS. **Synthetic sandbox data only.** | Retire before real company testing. |
| **Option 1: Same Windows Server VM (Baseline Target)** `[PLANNED - TARGET]` | Copilot Studio → Company Domain `:443` → Caddy → `127.0.0.1:3000` (MCP Service) → `127.0.0.1:9000` (TallyPrime) | Plaintext Tally XML (`9000`) stays **100% on loopback**; lowest latency and cost. Shares VM CPU/RAM with Tally; requires a **non-interactive Tally instance** so Accounts team GUI prompts never block XML port `9000`. | **Preferred Staging & Production model** if IT permits `:443` ingress and Accounts does not use the exact same Tally GUI session. |
| **Option 2: 2-VM Split (DMZ App VM + Private Tally VM)** `[PLANNED - TARGET]` | Copilot Studio → DMZ VM (`Caddy :443` + `MCP :3000`) → Private VNet / Encrypted Tunnel → Tally VM (`:9000` locked to App VM IP) | Isolates internet-facing Caddy `:443` from the Finance Tally VM. Requires VNet/IPsec/TLS between VMs (Tally `:9000` is unencrypted HTTP) and private firewall restriction to App VM IP only. | Use if IT policy prohibits `:443` listeners on the Finance Tally Server VM. |

**Mandatory Live-Tally Safety Constraint:** TallyPrime's XML server on port `9000` is single-threaded and halts whenever a modal UI prompt appears on screen. Production/Staging deployment must never point MCP at an interactive Accounts user's desktop session; Tally availability with no active RDP session logged in must be verified on the host before UAT.

---

## 3. Technology Stack

| Layer | Technology / Package | Version / Detail | Purpose & Notes |
|---|---|---|---|
| **Runtime** | Node.js | `>= 22.0.0` | Executes compiled ESM backend (`dist/server.mjs`) |
| **Language** | TypeScript (`tsc`) | `^7.0.2` (dev) | Strict static typing compiled cleanly to `dist/*.mjs` |
| **HTTP Server & Middleware** | Express, Helmet, CORS, `express-rate-limit`, `dotenv` | Express `^5.3.0`, Helmet `^8.3.0`, CORS `^2.8.6`, RateLimit `^8.7.5`, dotenv `^18.0.10` | Streamable HTTP transport, security headers (`no-store`, `nosniff`, `noindex`), CORS allowlist, IP rate limits, global password backoff |
| **MCP Protocol** | `@modelcontextprotocol/sdk` | `^1.32.2` | Streamable HTTP (`/mcp`) & `stdio` protocol negotiation and tool schema registration (`zod`) |
| **Tally Transport & XML** | HTTP XML + `fast-xml-parser` + `nunjucks` | `fast-xml-parser ^5.11.2`, `nunjucks ^3.2.4` | Sends typed TDL Export templates (`pull/*.xml`) over UTF-16LE HTTP to TallyPrime |
| **Excel Generation** | Built-in OOXML Writer (`src/xlsx-writer.mts`) + Node `zlib` | Zero external XLSX dependencies | Builds styled multi-tab `.xlsx` workbooks, Indian number format (`#,##,##0.00`), frozen panes, auto-filters, Excel formulas + cached values, OWASP formula-injection sanitization |
| **In-Memory Store** | `ReportStore` (`src/reports/store.mts`) | Bounded RAM cache | Default 15-min TTL (`900000 ms`), max 50 files, max 50 MB LRU cache |
| **Analytics (Pilot Only)** | `@duckdb/node-api` | `^1.4.1-r.4` | Caches table tool results (`trial-balance`, `gstr1-summary`, etc.) for `export-table-to-excel`. Arbitrary SQL tool (`query-database`) is excluded in target production profile |
| **Identity Provider & Outbound Hygiene** | Microsoft Entra ID `[IMPLEMENTED - PHASE 1 LOCAL]` / Azure App Registration `[PLANNED - TARGET]` | OAuth 2.0 v2.0 / OIDC + JWKS (`RS256` via Node `crypto`) | Replaces shared-password OAuth under `AUTH_MODE=entra-jwt`; external upstream icon/site metadata (`claudally.jinacode.systems`) and GitHub release polling (`api.github.com`) removed and enforced by `outbound-network-guard.test.mts` |
| **Reverse Proxy & Hosting** | Caddy + Windows Server 2022 + NSSM / WinSW `[PLANNED - TARGET]` | Native Windows Services | Public TLS termination (`:443`) + process supervision under least-privilege Windows service account (no Docker Desktop) |
| **Client & M365 Channel** | Microsoft Copilot Studio + Power Automate Agent Flows + Microsoft Teams | Streamable HTTP + Adaptive Cards v1.5 | Conversational interface, end-user SSO, SharePoint/OneDrive upload, and Graph/OneDrive PDF export |

---

## 4. Functional Requirements

### 4.1 Company Discovery & Context Scoping (`FR-01`)
- **`[IMPLEMENTED - PILOT]`**: `list-loaded-companies` queries active companies in Tally; `get-period` retrieves the company's FY range; `status` / `get-context` report connectivity and read-only posture.
- **`[IMPLEMENTED - PHASE 1 LOCAL]`**: Under `AUTH_MODE=entra-jwt` / `MCP_PROFILE=review-readonly`, mutable process-global `activeCompany` injection is bypassed; tools resolve explicit `targetCompany` (or sole authorized company) strictly within the verified principal's `AccessPolicy` allowlist so concurrent users never collide across companies. `status` and `list-loaded-companies` disclose only authorized loaded companies.

### 4.2 Read-Only Financial & GST Queries (`FR-02`)
- **`[IMPLEMENTED - PILOT]`**: Read-only tools covering Trial Balance (`trial-balance`), Profit & Loss (`profit-loss`), Balance Sheet (`balance-sheet`), Chart of Accounts (`chart-of-accounts`), Ledger list/search (`list-master`, `search-master`), Ledger Account (`ledger-account`), Outstanding Bills (`bills-outstanding`), Stock Summary (`stock-summary`), Party details (`party-details`), and GST (`gstr1-summary`, `gstr2-summary`, `gst-hsn-summary`, `gst-voucher-details`).
- **`[IMPLEMENTED - PILOT]`**: Fixed TDL field sign/value bugs in `pull/trial-balance.xml` (`$DebitTotals`, `$CreditTotals`, `$ClosingBalance`) so debits/credits return positive totals and actual closing balances.

### 4.3 Management Excel Reports Engine (`FR-03`)
- **`[IMPLEMENTED - PILOT]`**: Exposes `list-excel-report-templates` and `generate-excel-report` supporting all 8 required management workbooks:
  1. `cash_flow` — Cash Flow Summary (Operating, Investing, Financing), Monthly Trend, Cash & Bank Balances, Voucher Register, Reconciliation
  2. `service_billing` — Billing Summary, Customer Summary, Monthly Billing, Invoice Register (excl. credit notes separately), Reconciliation
  3. `profit_and_loss` — **`Profit & Loss (Tally)`** (classic Tally horizontal Dr./Cr. T-Account with vertical divider, `Gross Profit c/o` → `Gross Profit b/f` → `Nett Profit`, indented ledgers under Trading & Indirect groups), **`P&L Statement`** (detailed vertical indented schedule with `% of Revenue`), `Quarterly Comparison`, `Ledger Schedule`, `Reconciliation`
  4. `investment` — Investment Summary, Transactions, Reconciliation
  5. `m365_profitability_quarterly` — Quarterly Profitability (Revenue, Direct Costs, Gross Margin, Opex, Allocated Shared Opex, Net Profit), Matched Ledgers, Unmapped Pool, Cost Centres, Reconciliation
  6. `it_security_profitability_quarterly` — IT Security Quarterly Profitability + reconciliation
  7. `si_fms_profitability_quarterly` — SI & FMS Quarterly Profitability + reconciliation
  8. `expense_sheet_quarterly` — Quarterly Expense Sheet, Group Summary, Top 25 Expense Ledgers, Reconciliation
- **Educational Mode Support `[IMPLEMENTED - PILOT]`:** Automatically detects Tally Educational mode (`01`/`02`/`31` date restriction) and derives isolated quarter activity (`Q_i = S_i - S_{i+1}` from quarter-start `01st` dates) so Q1–Q4 never double-count.
- **Configurable Segment/COA Mappings `[IMPLEMENTED - PILOT]`:** `TALLY_REPORT_MAPPINGS_PATH` loads a Finance-approved JSON mapping file (`report-mappings.json`) without code edits; unmapped ledgers reconcile transparently in `Unmapped Pool` and `Reconciliation`.

### 4.4 Ad-Hoc Table Excel Export (`FR-04`)
- **`[IMPLEMENTED - PILOT]`**: `export-table-to-excel` exports cached table outputs into formatted `.xlsx` files.
- When exporting the 6-column Trial Balance schema, renders standard Tally **Debit / Credit** columns (`Opening Debit`, `Opening Credit`, `Transactions Debit`, `Transactions Credit`, `Closing Debit`, `Closing Credit`) + `Group Summary` rollup, neutralizing `Profit & Loss A/c` current-year double-counting so `Closing Debit == Closing Credit`.

### 4.5 In-Chat Microsoft 365 Experience & On-Demand PDF (`FR-05`) `[PLANNED - TARGET]`
- **Workflow:** Copilot Studio calls `generate-excel-report` → receives short-lived `downloadUrl` + `fileName` + KPI `summary` → invokes a Copilot Studio **Agent Flow (Power Automate)** or **Microsoft Graph API** upload to store the `.xlsx` in the user's OneDrive for Business or approved Finance SharePoint library (never routing raw binary Base64 bytes through LLM prompt context).
- **On-Demand PDF:** Generate `.pdf` cleanly on demand via OneDrive `Convert file (PDF)` or Microsoft Graph `GET /drives/{driveId}/items/{itemId}/content?format=pdf` on the uploaded workbook without installing headless Chromium or LibreOffice on the Tally VM.
- **In-Chat Presentation:** Return a Microsoft Teams-compatible **Adaptive Card (schema v1.5)** with `Action.OpenUrl` pointing to the SharePoint/OneDrive `webUrl` (URL-encoding `{` and `}` if present) so files open directly inside Excel Online / Teams / PDF Viewer via Microsoft 365 SSO.

### 4.6 Transaction Classification Review (`FR-06`)
- **`[IMPLEMENTED - PILOT]`**: Chat-based Mode 2 reasoning using supplied Accounting Rules and Chart of Accounts (`Correct` / `Incorrect` / `Needs Review` with mandatory finance validation disclaimer).
- **`[PLANNED - TARGET]`**: Deterministic Day Book review module ingesting structured, versioned rules + approved COA schema (with explicit ambiguity handling and Excel audit output per the modular design plan).

### 4.7 Strictly Prohibited Capabilities in Production Profile (`FR-07`) `[IMPLEMENTED - PHASE 1 LOCAL]`
- Under `MCP_PROFILE=review-readonly` (default when `AUTH_MODE=entra-jwt`), `mcpServer.registerTool` permits strictly the 26 read/report tools in `REVIEW_READONLY_TOOLS`.
- Zero financial write tools (`create-voucher`, `alter-voucher`, `delete-voucher`, `import-vouchers`, `create-ledger`, etc.) registered or reachable.
- Zero `query-database` (arbitrary SQL), `tally-raw-xml-probe`, `gui-screenshot` / `gui-send-keys`, `load-company`, `switch-company`, `list-companies` (filesystem scan), or Tally process restarts.
- Startup fails closed (`process.exit(1)`) if `AUTH_MODE=entra-jwt` is missing `ENTRA_TENANT_ID`, `ENTRA_AUDIENCE`, or a valid non-empty `AUTH_POLICY_PATH` policy, or if multi-tenant authorities (`common`/`organizations`/`consumers`) are configured.

---

## 5. Security & Authentication Architecture

### 5.1 Current Pilot Auth vs. Production Entra ID Auth

| Control Area | Pilot Baseline (`[IMPLEMENTED - PILOT]`) | Target Staging / Production (`[IMPLEMENTED - PHASE 1 LOCAL]` / Azure/M365 `[PLANNED - TARGET]`) |
|---|---|---|
| **Identity Provider** | Built-in OAuth 2.1 server (`/register`, `/authorize`, `/token`) backed by a single shared `.env` `PASSWORD` | **Microsoft Entra ID** single-tenant OAuth 2.0 v2.0 + OIDC/JWKS (`AUTH_MODE=entra-jwt`); built-in `/register`, `/authorize`, `/token`, `/reports/auth`, `/status`, and `.oauth-*.json` persistence disabled (`[IMPLEMENTED - PHASE 1 LOCAL]`) |
| **Copilot Connection Auth** | Dynamic Client Registration + shared password login | **Manual OAuth 2.0** in Copilot Studio with **End-user credentials** + Agent **Authenticate with Microsoft** (`[PLANNED - TARGET]` in Azure/Copilot) |
| **Token Validation** | Exact lookup against `.oauth-tokens.json` | Cryptographic `RS256` signature verification via Entra JWKS (`EntraJwtVerifier`), validating `iss`, `tid`, `aud`, `exp`/`nbf`, `scp`, `roles`, `oid` on `POST`, `GET`, and `DELETE /mcp` (`[IMPLEMENTED - PHASE 1 LOCAL]`) |
| **User → Company / Tool RBAC** | Shared password grants access to all visible companies/read tools | Verified `claims.oid` + Entra `roles`/security groups checked via `AccessPolicy` (`AUTH_POLICY_PATH`) & `REVIEW_READONLY_TOOLS`; rejected **before** any Tally call, plus DuckDB `tableID` ownership binding (`[IMPLEMENTED - PHASE 1 LOCAL]`) |
| **Session Ownership** | In-memory `mcp-session-id` bound only to server process | `mcp-session-id` bound to `{ tenantId, objectId (oid) }` with `maxSessions` cap and idle/max TTL eviction; cross-user session reuse returns `403` (`[IMPLEMENTED - PHASE 1 LOCAL]`) |
| **Report Download Auth** | Short-lived HMAC `signed-token` (`?token=...`) or `session-or-password` cookie | Principal-scoped `entra-bearer` download enforcement (`403` for non-owners; `[IMPLEMENTED - PHASE 1 LOCAL]`), plus Phase 2 OneDrive/SharePoint upload via M365 SSO (`[PLANNED - TARGET]`) |

### 5.2 Exact Microsoft Entra ID Configuration Specification `[PLANNED - TARGET]`
1. **Entra App Registration (Single-Tenant):**
   - **Supported Account Types:** Single tenant (`Accounts in this organizational directory only`).
   - **Expose an API:** Application ID URI `api://<client-id>`, scope `Tally.Read` (`api://<client-id>/Tally.Read`).
   - **Manifest:** `"requestedAccessTokenVersion": 2` (v2.0 JWTs).
   - **Enterprise Application:** `Assignment required = Yes`; only authorized Finance/Management Entra security groups assigned.
2. **Copilot Studio Connector Mapping (OAuth 2.0 → Manual):**
   - **Authorization URL:** `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize`
   - **Token URL & Refresh URL:** `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`
   - **Scopes:** `api://<client-id>/Tally.Read offline_access` *(must include `api://<client-id>/Tally.Read` so Entra issues a token for Tally MCP's audience rather than Microsoft Graph)*
   - **Redirect URI:** Copy the exact callback URL generated by Copilot Studio and register **only** that exact URL under Entra **Authentication → Platform: Web** (never wildcards).
3. **Why Public Domain URL Does Not Equal Public Data Exposure:**
   - The public hostname (`https://tally-staging.<company>.com/mcp` or `https://tally-mcp.<company>.com/mcp`) is protected at the application edge by Entra `RS256` token verification, Entra `Assignment required = Yes`, Caddy route allowlisting, IP rate limits, and non-routable loopback binding (`127.0.0.1:3000` / `127.0.0.1:9000`).
   - Personal domains/tunnels (such as `tally.rahulporel.com`) must **never** carry real company financial data.

### 5.3 Host, Proxy & Data-Handling Controls
- **Caddy Reverse Proxy (`:443`) `[PLANNED - TARGET]`:** Terminates TLS directly on the company domain and proxies only `/mcp`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, and (if enabled) `/reports/*`. Rejects `/status`, root `/`, and admin endpoints.
- **Windows Service Isolation `[PLANNED - TARGET]`:** Dedicated non-admin Windows service account (`Logon as a service` only, not `LocalSystem`), read-only ACLs on code/binaries, no interactive GUI desktop rights, no blanket file-system access to Tally's raw data directory.
- **Network / Firewall `[PLANNED - TARGET]`:** Inbound `:443` only (plus `:80` solely if ACME HTTP-01 requires it); ports `3000`, `9000`, and public RDP blocked (IPv4 & IPv6); management RDP allowed only via VPN / Azure Bastion. Optional Azure WAF / Power Platform egress filtering verified against Microsoft routing before enforcing IP rules.
- **Audit Logging & Spreadsheet Security:** Audit entries record metadata only (`timestamp`, verified `principal`, `tool`, approved `company`, counts, status, duration)—redacting financial payloads, narrations, secrets, and tokens. Text written into `.xlsx` cells undergoes OWASP formula-injection escaping (`=`, `+`, `-`, `@`, tab, CR prefixed with `'`).

---

## 6. Non-Functional Requirements

| Category | Requirement | Implementation / Target |
|---|---|---|
| **Latency & Timeouts** | Prevent hung Tally modal dialogs from stalling the server | Tally pre-flight ping capped at `3000 ms`; XML HTTP pull capped at `30000 ms`; request queue & bounded concurrency (`[PLANNED - TARGET]`) |
| **Resource Caps** | Bound memory and HTTP exposure | `ReportStore` capped at 50 cached reports, 50 MB RAM, 15-min TTL; `REPORT_RATE_LIMIT_MAX` (60/min), `AUTH_RATE_LIMIT_MAX` (10/min), max query/output limits |
| **Security Headers** | Prevent browser caching, token leaks, and search indexing | `Helmet`, `Cache-Control: no-store, private`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, sanitized JSON/HTML errors (no stack traces) |
| **Availability & Recovery** | Graceful Windows Service stop/recovery; clear stale-session handling | `server.mts` closes keep-alive sockets within 5s on stop; NSSM/WinSW crash recovery; documented rollback procedure in `docs/deployment/ROLLBACK.md` |
| **Portability & Compliance** | Clean TypeScript build on Windows Node `>=22`, isolated tests, AGPL preservation | Tests must isolate state directory/configuration and never load real `.env` or touch production Tally; preserve `AGPL-3.0-or-later` & `NOTICE` attribution |

---

## 7. Phased Execution Plan & Acceptance Gates

Execution proceeds **only one phase at a time**, verifying tests and security gates before advancing:

| Phase | Deliverables & Engineering Tasks | Owner | Exit / Acceptance Gate |
|---|---|---|---|
| **Phase 0: Sandbox Pilot** *(Current)* | Local Node MCP behind `tally.rahulporel.com`, synthetic `Copilot Sandbox Pvt Ltd` data, 8 management Excel reports (including Tally T-Account P&L + EDU quarterly fix), Tally Trial Balance export, hardened `signed-token` 1-click download | Dev / Rahul | **53/53** isolated unit/HTTP tests passing; live Copilot verification of new Trial Balance & Tally P&L layouts **`UNVERIFIED`** until restarted |
| **Phase 1: Entra Auth & Locked Read-Only Profile** *(Implemented Locally — Live Entra `UNVERIFIED`)* | Implemented `AUTH_MODE=entra-jwt` (`EntraJwtVerifier` RS256/JWKS verification via Node `crypto`), `/.well-known/oauth-protected-resource` pointing to Entra, disabled `/register`/`/authorize`/`/token`/`/reports/auth`/`/status` & `.oauth-*.json` in Entra mode, bound `mcp-session-id`, DuckDB `tableID`s & `/reports/*` (`entra-bearer`) to `oid`/`tenantId`, added `AccessPolicy` pre-Tally RBAC, locked `MCP_PROFILE=review-readonly` to 26 read/report tools, removed global `activeCompany` injection & custom SQL in read-only mode, and redacted `[audit]` log args | Dev | Verified locally in `src/entra-auth.test.mts` with synthetic RS256 JWKS & fake Tally (dual-user session, company, DuckDB `tableID`, and download isolation, key rotation, `maxSessions`, idle TTL); **live Azure Entra & Copilot invocation `UNVERIFIED` until Phase 3** |
| **Phase 2: M365 Agent Flow & On-Demand PDF** | Build Copilot Studio Agent Flow (`downloadUrl` → OneDrive/SharePoint upload → optional OneDrive/Graph PDF conversion → Adaptive Card v1.5 `Action.OpenUrl`) | Dev + Power Platform Maker | Verified `.xlsx` and `.pdf` opening directly inside Teams / Excel Online with Microsoft 365 SSO |
| **Phase 3: Staging VM + Sanitized Company + Team UAT** | Provision Windows Server 2022 Staging VM, load IT/Finance-approved sanitized company copy, configure Entra App Registration (`api://<id>/Tally.Read`, `Assignment required = Yes`), install Node Windows Service + Caddy (`:443`), configure real `report-mappings.json`, share Staging Copilot agent (`End-user credentials`) with team testers | IT / Azure Admin + Finance + Dev | Staging service survival across RDP logoff/reboot verified (`V12`–`V13`); real two-user Copilot tests pass (`V14`); Finance reconciles all 8 reports against sanitized Tally (`V15`); IT rollback rehearsed (`V16`) |
| **Phase 4: Production Cutover** | Separate Production Entra App Registration, approved company host (dedicated non-interactive Tally instance or DMZ VNet split), AGPL/`NOTICE` & security sign-off, low-volume Finance UAT (`V17`) | IT + Security + Finance Approvers | Formal written change-window approval, zero P0 findings, documented support/rollback ownership |

---

## 8. Immediate Open Inputs Needed to Execute Phase 1 → Phase 3

1. **Phase 1 Code Complete (Tested Locally):** Local `.env` remains in sandbox pilot mode (`AUTH_MODE=local-oauth-password`); switch to `AUTH_MODE=entra-jwt` on Staging once IT supplies Entra & policy inputs below.
2. **IT confirmation on Hosting Option:** Same Windows VM with non-interactive Tally instance vs. 2-VM DMZ + Private VNet split.
3. **Microsoft Entra details (when IT creates the Staging App Registration):** Tenant ID, Staging Client ID, API Scope (`api://<id>/Tally.Read`), and desired group/role-to-company mapping format (no secrets in Git/chat).
4. **Finance confirmation:** Approved sanitized company copy and Chart of Accounts mappings for `report-mappings.json`.
