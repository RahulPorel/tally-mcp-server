# Track A Production Research Report — Agent Store Publishing, Identity/RBAC, Tally Security, Connectivity & Licensing

> **Captured:** 2026-12-21 (`IST`) | **Status:** Read-only architecture & security research (`UNVERIFIED` live cloud/GOLD assertions marked explicitly).  
> **Related Docs:** [SESSION_HANDOFF.md](../SESSION_HANDOFF.md) | [SECURITY_REVIEW.md](../security/SECURITY_REVIEW.md) | [DECISIONS.md](DECISIONS.md) | [OPEN_QUESTIONS.md](OPEN_QUESTIONS.md)

---

## 1. Executive Summary

Investigation of the current `Matrix3D-Tally-MCP` codebase alongside Microsoft Learn and Tally XML documentation identified **four critical production findings** for rolling out **Track A (dedicated isolated stack per customer company)**:

1. **Zero-`Open connection manager` Channel Options:** Besides the **Custom Teams Bot + Entra OBO Engine** already implemented in [handler.mts](../../src/teams/handler.mts) (`Option A`), **Microsoft 365 Declarative Agents + MCP Plugin (Microsoft 365 Agents Toolkit)** supports Entra SSO directly against `/mcp` with **zero Azure Bot** and **zero Azure OpenAI**—using an inline `"Connect to continue / Allow"` consent button instead of Power Platform's Connection Manager, provided users hold a Microsoft 365 Copilot seat or Azure Pay-As-You-Go Copilot Credits.
2. **Tally Security & Role-Based Access (`SVCOMPANYUSER` vs `SVUSERNAME` + Backend `AccessPolicy` v2):**
   - [tally.mts](../../src/tally.mts#L217-L222) currently injects `<SVCOMPANYUSER>` / `<SVCOMPANYPASSWORD>` instead of standard TallyPrime XML `<SVUSERNAME>` / `<SVPASSWORD>` tags.
   - Employees should **never** enter Tally passwords in chat and do **not** need emails inside TallyPrime. Instead, define custom **Entra App Roles** on the `Tally-MCP` App Registration (assigned by email in Entra Enterprise Apps) and enforce **Company + Tool + Report + Bill Nature + Excluded Ledger Groups** in backend `AccessPolicy` v2.
3. **Open Codebase Hardening Items (Post-Staging Review):** While P0 auth/profile/ownership issues (`S01`–`S05`, `S09`–`S11`) are mitigated, `postTallyXMLDirect` in [tally.mts](../../src/tally.mts#L239-L289) still lacks HTTP status rejection (`>= 400`), XML byte caps (`S08`), DTD/entity guards (`S12`), and `<SVUSERNAME>` support; Staging also ran under `LocalSystem` rather than a non-admin Windows service account (`S13`).
4. **Commercial Licensing Gate (`D02` / `S15`):** [LICENSE](../../LICENSE) (`AGPL-3.0-or-later`) and [NOTICE](../../NOTICE) impose source-disclosure and non-removable Jina Code Systems LLP attribution requirements (`AGPL § 7(b)`) before commercial client distribution.

---

## 2. Microsoft Agent Store ("Built for your org") Distribution Options Compared

All three options below can be restricted to a single customer tenant (`Apps → Built for your org` in Microsoft Teams / `Built by your org` in M365 Agent Store) without waiting for public Microsoft Partner Center marketplace approval:

| Feature / Requirement | Path 1 (`Option A`, Built Locally): Teams App Package + Entra OBO (`ENABLE_TEAMS_BOT=true`) | Path 2: M365 Declarative Agent + MCP Plugin (M365 Agents Toolkit) | Path 3 (Current Staging): Copilot Studio + Native MCP Server |
|---|---|---|---|
| **Agent Store UX** | Opens directly to personal chat in Teams (`Built for your org`) | Appears directly in Microsoft 365 Copilot / Agent Store (`Built by your org`) | Appears in Teams (`Built for your org`), subject to channel rules |
| **`Open connection manager`?** | **None.** Silent Teams SSO (`signin/tokenExchange`) + Entra OBO | **No Connection Manager UI.** Uses inline first-run Entra `"Allow"` consent card (`UNVERIFIED` live) | **Yes.** `End user credentials` shows `Open connection manager` once per employee |
| **Needs Azure Bot Resource?** | **Yes** (`Single Tenant`, `F0`/`S1`) | **No** *(managed by Microsoft 365 Copilot)* | **No** *(managed by Copilot Studio)* |
| **Needs Azure OpenAI / Foundry?** | **Yes** (`AZURE_OPENAI_*`) | **No** *(uses Microsoft 365 Copilot LLM)* | **No** *(uses Copilot Studio LLM)* |
| **MCP Discovery & Tools** | Native `@modelcontextprotocol/sdk` (`tools/list` / `tools/call`) | Native remote `/mcp` plugin (`manifest.json` + `ai-plugin.json` + `declarativeAgent.json`) | Native remote `/mcp` wizard |
| **Excel & PDF Downloads** | Native **Adaptive Card v1.4** buttons + Entra PKCE browser sign-in | Markdown download links + Entra PKCE browser sign-in (`UNVERIFIED` in M365 Copilot) | Markdown download links + Entra PKCE browser sign-in |
| **Billing / Licensing Model** | Azure OpenAI tokens + VM hosting | **M365 Copilot seat** per user, OR **Copilot Chat PAYG Copilot Credits** (`~$0.01`/credit US list per MS Learn; confirm INR tenant pricing) | **Copilot Studio capacity / Credits** (`1` classic, `2` generative, `5` MCP action, `10` graph grounding) |

> **Note on Path 3 Manual Auth (`Option B`):** Switching Copilot Studio to `Authenticate manually` (`System.User.AccessToken`) + Topic `Send HTTP request` hides `Open connection manager` without Azure Bot/OpenAI, **but** requires detaching the `Teams & M365 Copilot` lock and confirming no Power Platform admin policy blocks manual auth (currently disabled on user screenshot).

---

## 3. Identity, Entra App Roles & TallyPrime RBAC Deep-Dive

### 3.1 Verified Code State Today
- **JWT Claims ([entra.mts](../../src/auth/entra.mts#L295-L321)):** Already validates single-tenant `RS256`, `iss`, `tid`, `aud`, `scp`/`roles`, and extracts `objectId` (`oid`), `roles`, and `groups` into `VerifiedPrincipal`.
- **Policy Enforcement Today ([policy.mts](../../src/auth/policy.mts#L134-L172), [mcp.mts](../../src/mcp.mts#L4149-L4216)):** Enforces company-name allowlists (`defaultCompanies`, `users`, `roles`, `groups`) and blocks non-`REVIEW_READONLY_TOOLS` globally. **Gap:** Within an allowed company, every principal receives all 26 read tools, all 8 report templates, both `receivable` & `payable` bills, and unredacted ledger groups.
- **Tally XML Authentication Today ([tally.mts](../../src/tally.mts#L216-L225)):** Reads `TALLY_COMPANY_USER` / `TALLY_COMPANY_PASSWORD` and injects `<SVCOMPANYUSER>` / `<SVCOMPANYPASSWORD>`. Official Tally XML expects **`<SVUSERNAME>` / `<SVPASSWORD>`** inside `<STATICVARIABLES>`.

### 3.2 Recommended Role-Based Architecture (Without Password Prompts)
1. **Entra App Roles on `Tally-MCP` Resource App:** Create App Roles on **`Tally-MCP`** (so Entra includes them in the `roles` claim of the downstream `/mcp` audience token, e.g., `Tally.Owner`, `Tally.View`, `Tally.Access`, `Tally.GST`) and set **Enterprise Applications → Properties → `Assignment required? = Yes`** so unassigned staff are rejected by Entra itself.
2. **Backend `AccessPolicy` v2 (`auth-policy.json`):** Enforce additive/deny role policies for:
   - `companies` (existing)
   - `allowedTools` / `deniedTools` (intersected with `REVIEW_READONLY_TOOLS` + filtered in `tools/list`)
   - `allowedReportTypes` / `deniedReportTypes` (filtered in `list-excel-report-templates` + `generate-excel-report`)
   - `billNatures` (`['receivable']` vs `['payable']`) & `partyTypes` (`['debtors']` vs `['creditors']`)
   - `excludedGroups` / `excludedLedgers` (stripped **before** DuckDB `cacheTable`, chat output, or `export-table-to-excel`)
3. **TallyPrime Side (`127.0.0.1:9000`):** Switch `<SVCOMPANYUSER>` / `<SVCOMPANYPASSWORD>` to standard **`<SVUSERNAME>` / `<SVPASSWORD>`** for a single dedicated `MCP Read-Only` Tally service credential (never ask employees for Tally passwords in chat, and never replay `Tally.NET` emails like `info@matrix3d.com`). Test on TallyPrime GOLD (`UNVERIFIED`) whether TDL `<COLLECTION>` exports honor Tally `Security List` restrictions under a restricted `<SVUSERNAME>`.

---

## 4. Security & Transport Hardening Checklist (From `SECURITY_REVIEW.md` vs Current `src/`)

| Review ID | Current Status in Code | Remaining Work Before Client Production |
|---|---|---|
| `S01`–`S05` (Auth, `/mcp` verbs, `/reports` `ownerOid`, DuckDB `tableOwnership`, read-only tools) | **Mitigated** for company isolation ([entra.mts](../../src/auth/entra.mts), [database.mts](../../src/database.mts#L12-L39), [policy.mts](../../src/auth/policy.mts#L18-L45)) | Add tool/report/ledger-group RBAC (`AccessPolicy` v2) and case-insensitive role matching |
| `S07`, `S09`–`S11` (`/` & `/status` blocked, no plaintext password store in `entra-jwt`, metadata audit allowlist) | **Mitigated** ([http-app.mts](../../src/http-app.mts), [mcp.mts](../../src/mcp.mts#L71-L108)) | Add negative tests verifying query-string keys rejected in `entra-jwt` & no narration leakage |
| `S08`, `S12`, `F07` (Tally XML status/byte/DTD bounds) | **Open gap** in [tally.mts](../../src/tally.mts#L239-L289) (`postTallyXMLDirect` accepts any HTTP status, unbounded string length, no `<!DOCTYPE` rejection) | Reject non-2xx Tally HTTP status, enforce `TALLY_MAX_RESPONSE_BYTES` (e.g. `25 MB`), reject `<!DOCTYPE` / `<!ENTITY`, and fix `<SVUSERNAME>`/`<SVPASSWORD>` tags |
| `S13` (Windows service account & ACLs) | **Partially complete** ([install-service.ps1](../../scripts/deploy/install-service.ps1) supports `-ServiceAccount` & `-ConfigureNtfsAcls`, unused in Staging) | Provision dedicated non-admin service account (`Logon as a service` only) + test RDP disconnect/reboot resilience (`V12`) |
| `S15` / `D02` (`AGPL-3.0-or-later` commercial gate) | **Open legal gate** ([LICENSE](../../LICENSE), [NOTICE](../../NOTICE)) | Confirm Jina Code Systems LLP commercial license or full AGPL compliance before selling to clients |

---

## 5. Client Tally Connectivity Options (Track A VM / On-Prem PCs)

| Topology | How Client Connects | Pros | Trade-Offs / Security Notes |
|---|---|---|---|
| **Option 1: Caddy `:443` + Static IP/DNS** *(Current Staging)* | Direct HTTPS `443` → VM Caddy → `127.0.0.1:3000` | Zero relay hops; simple NSSM setup; automatic Let's Encrypt TLS | Requires static public IP + IT approving inbound TCP `443` (and `80` for HTTP-01); no managed WAF ([TO_BE.md](TO_BE.md)) |
| **Option 2: Azure Relay Hybrid Connections (+ APIM)** | Client VM opens outbound WebSocket to Azure Relay (`0` inbound ports) | Enterprise Microsoft-native zero-inbound tunnel for strict client firewalls | Adds Azure Relay/gateway infrastructure and relay listener integration |
| **Option 3: Cloudflare Tunnel (`cloudflared`)** | Client VM opens outbound tunnel to Cloudflare edge | Zero inbound firewall ports; easy DNS | Legacy path frozen in [cloudflare-tunnel-provisioning.md](../cloudflare-tunnel-provisioning.md); vendor-owned Cloudflare terminates TLS in data path unless **customer owns the Cloudflare zone/account** |

---

## 6. Resource & Cost Model Summary

- **VM Bottleneck:** TallyPrime XML (`127.0.0.1:9000`) is single-threaded. `withTallyXmlSlot()` serializes queries 1-at-a-time (`TALLY_XML_MAX_CONCURRENT=1`, `TALLY_XML_MAX_QUEUE=64`, `30s` timeout). Heavy multi-report prompts are rate-capped to `<= 1` workbook per turn in `TeamsOrchestrator` and `COPILOT_INSTRUCTIONS.md`.
- **Memory Bounds:** `ReportStore` caps workbook cache at `REPORT_MAX_BYTES = 50 MB` and `REPORT_MAX_COUNT = 50` (`15 min` default TTL); PDFs render lazily under row/page caps (`src/pdf-writer.mts`).
- **AI Metering:**
  - *Copilot Studio:* Pooled **Copilot Credits** (`1`–`10` per event; `5` per MCP action call), visible in Power Platform Admin Center / M365 Cost Management.
  - *Custom Teams Bot (`Option A`):* Direct Azure OpenAI token pricing (no Copilot Studio credits consumed).
  - *M365 Declarative Agent + MCP:* Covered by M365 Copilot seat license, or Azure PAYG Copilot Credits for non-licensed users.

---

## 7. Next Decisions Required Before Implementation Starts

1. **Choose Primary Track A Store & SSO Channel:**
   - **A)** Custom Teams Bot + OBO (`Option A` — already built locally, needs Azure Bot + Azure OpenAI, works for M365 users without Copilot licenses)
   - **B)** M365 Declarative Agent + MCP Plugin (`Option C` — zero Azure Bot, zero Azure OpenAI, requires M365 Copilot license or PAYG Copilot Credits; verify inline Entra SSO consent UX in staging)
   - **C)** Copilot Studio Topics + `POST /api/copilot/tool` (`Option B` — only if tenant admin unlocks `Authenticate manually`)
2. **Confirm Default Role Matrix for `AccessPolicy` v2:** Approve role presets (e.g., `Tally.Owner`, `Tally.View`, `Tally.Access`, `Tally.GST`) and any initial `excludedGroups`.
3. **Confirm Client Ingress Model & Legal Clearance:** Approve Caddy `:443` vs Azure Relay / customer-owned Cloudflare Tunnel, and confirm `AGPL-3.0-or-later` commercial distribution plan.
