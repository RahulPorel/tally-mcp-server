# Matrix3D Tally MCP — System Architecture & Requirements Specification (SRS)

**Document Version:** 2.1 (**Locked Target Architecture**)  
**Date:** 2026-12-21  
**Codebase & License:** Single application repository (`MCP_PROFILE=review-readonly`, `AUTH_MODE=entra-jwt`) licensed under `AGPL-3.0-or-later` (retain upstream `NOTICE` copyright and Jina Code Systems LLP attribution prior to external distribution).  
**Setup Checklist:** [M365 Declarative Agent + Entra + VM Guide](deployment/M365_DECLARATIVE_AGENT_GUIDE.md) | **End-User Prompts:** [Prompt Guide](USER_PROMPT_GUIDE.md)

---

## 1. Executive Summary (Locked Architecture)

**Matrix3D Tally MCP** connects **TallyPrime** ERP directly into **Microsoft 365 Copilot and Microsoft Teams** as a read-only financial reporting assistant.

To keep setup simple, secure, and cost-efficient, this specification locks the following design:

1. **Distribution (`Built by your org`):** Delivered as a **Microsoft 365 Declarative Agent + Remote MCP Plugin** provisioned via M365 Admin Center. Employees see it automatically inside Teams and M365 Copilot — with **no Connection Manager popups**, **no manual user setup**, and **no separate Azure Bot Service or Azure OpenAI/Foundry resource cost**.
2. **Per-Employee Permissions (Microsoft Entra App Roles):** Employee access (companies, tools, Excel/PDF templates, Debtors vs. Creditors, and hidden Balance Sheet groups such as `Capital Account`) is controlled by IT via **Microsoft Entra ID** using corporate email assignments and enforced deterministically in our backend.
3. **Read-Only Tally Connection (Dedicated Service Account):** The backend connects to TallyPrime over loopback using **one restricted Read-Only Tally service user (`mcp_readonly`)**, while our server serializes Tally XML requests 1-at-a-time so multi-user chats do not crash Tally.
4. **Customer Isolation (Track A):** Each customer organization runs its own isolated VM + Entra app stack — zero shared multi-tenant data or cross-company mixing.
5. **Strict Read-Only Boundaries:** Financial voucher/master writes, arbitrary SQL (`query-database`), raw XML probes, GUI automation, and automatic Tally restarts are disabled in code.

---

## 2. How Everything Connects (End-to-End Flow)

```mermaid
flowchart LR
  U["Employee<br/>(Teams / M365 Copilot<br/>Built by your org)"] -->|"1. Signs in via Entra SSO<br/>(One-time Allow consent)"| DA["M365 Declarative Agent<br/>& Enterprise Token Store"]
  DA <-->|"2. Issues JWT with<br/>User Email + App Role"| ENTRA["Microsoft Entra ID<br/>(Tally-MCP App)<br/>Assignment Required = Yes"]
  DA -->|"3. HTTPS :443 (/mcp)<br/>+ User Bearer JWT"| CADDY["Caddy HTTPS Proxy<br/>(Ports 3000 & 9000 blocked externally)"]
  CADDY -->|"4. Loopback HTTP<br/>127.0.0.1:3000"| MCP["Matrix3D Tally MCP<br/>Verifies JWT + Role Policy<br/>FIFO Queue (1 XML at a time)"]
  MCP -->|"5. Loopback XML<br/>127.0.0.1:9000<br/><SVUSERNAME>mcp_readonly</SVUSERNAME>"| TALLY["TallyPrime<br/>(Read-Only Security List)<br/>Loaded Company"]
  MCP -->|"Excel (.xlsx) & PDF (.pdf)<br/>Locked to signed-in owner"| U
```

### Step-by-Step Request Flow
1. **Employee Opens Agent in Teams / M365 Copilot:** Sees **Matrix3D Tally** under *Built by your org* and asks a business question (e.g., *"Give me the Profit & Loss for FY 2026-27"* or *"Give me outstanding debtors ageing-wise"*).
2. **Silent Microsoft Entra Authentication:** Microsoft's Enterprise Token Store authenticates the employee with their corporate Microsoft 365 login (one-time *"Allow"* consent card on first use) and passes a signed Entra JWT identifying the user (`oid`) and their assigned **Entra App Role(s)** (`roles`).
3. **Edge & Reverse Proxy Security:** Traffic hits the organization's HTTPS endpoint (`:443`) terminated by **Caddy**, which forwards only allowlisted routes (`/mcp`, `/.well-known/oauth-protected-resource`, `/reports/*`) to `127.0.0.1:3000`. Ports `3000` (MCP) and `9000` (Tally) are blocked externally.
4. **Backend Verification & Role Filtering (`Matrix3D-Tally-MCP`):**
   - Verifies the Entra token signature via Microsoft's public JWKS keys (`iss`, `tid`, `aud`, `exp`, `scp`, `oid`).
   - Loads that user's effective policy from `AccessPolicy` (`auth-policy.json`) based on their Entra App Roles.
   - Hides disallowed tools right at `tools/list`, blocks unauthorized companies or report types before calling Tally, and strips restricted ledger groups/ledgers before caching or exporting.
5. **Serialized Read-Only Tally Query & Deliverable:** Requests enter a strict **FIFO queue (1 Tally XML call at a time)** to protect single-threaded TallyPrime, connect over `127.0.0.1:9000` using the **`mcp_readonly`** service login, and return formatted chat tables plus **owner-locked Excel (`.xlsx`) and PDF (`.pdf`)** download links.

---

## 3. Two-Layer Security Model (Entra Roles + Tally Service Account)

Access control uses **two complementary layers** so permissions are easy for IT to manage while Tally books remain protected at the database level.

```text
Layer 1 (Who sees what)       -> Microsoft Entra App Roles + Backend AccessPolicy
Layer 2 (Read-only ERP lock)  -> Single TallyPrime Service User (mcp_readonly)
```

### 3.1 Layer 1 — Per-Employee Access via Microsoft Entra App Roles

Instead of editing Tally user accounts whenever staff join, leave, or change departments, IT assigns corporate email addresses inside **Microsoft Entra ID -> Enterprise applications -> `Users and groups`** (`Assignment required? = Yes`, so unassigned employees cannot log in at all):

| Entra App Role | Typical Team | Authorized Scope Enforced in Backend (`AccessPolicy`) |
|---|---|---|
| **`Tally.Owner`** | Founders / Directors / Management | All approved companies, all 26 read-only tools, all 8 management Excel/PDF packs, and unrestricted ledgers/groups. |
| **`Tally.Accounts`** | Finance & Accounting Team | Financial statements (`Trial Balance`, `Profit & Loss`, `Balance Sheet`), `Expense Sheet`, `Service Billing`, GST, ledgers, and bills — with owner-sensitive Balance Sheet groups/ledgers (e.g., `Capital Account`, `Director Loan`) automatically redacted from exports and tables. |
| **`Tally.Access`** | Store / Dispatch / AR Team | Customer-facing & stock lookups only: `bills-outstanding` locked to `receivable` (Suppliers/`payable` blocked), `party-details` locked to `debtors` (`creditors` blocked), `stock-summary`, and approved masters (`ledger`, `stockitem`, etc.). Financial statements (`P&L`, `Balance Sheet`) are hidden and blocked. |
| **`Tally.GST`** | Tax & Compliance Team | GST reconciliation and returns only (`gstr1-summary`, `gstr2-summary`, `gst-hsn-summary`, `gst-voucher-details`, `stock-item-gst`, Excel/PDF export). |

*Users needing combined access (e.g., `Tally.Access` + `Tally.GST`) simply receive both App Roles in Entra ID and automatically get the union of both role scopes.*

### 3.2 Layer 2 — Why Tally Uses One Shared `mcp_readonly` Service Account

Our backend sends Tally XML requests with `<SVUSERNAME>` and `<SVPASSWORD>` configured for a single dedicated TallyPrime user (e.g., `mcp_readonly`), created inside Tally's **`Security List`** with Create, Alter, and Delete disabled and Browser/Remote access set to `No`.

**Why a dedicated read-only service user (instead of `Owner` or per-employee Tally logins)?**
1. **ERP-Level Write Protection:** Even if a future configuration error occurred outside the server, TallyPrime itself refuses any create, alter, cancel, or delete request from `mcp_readonly`.
2. **Required by Tally Security Control:** Live TallyPrime companies with Security Control enabled require valid Tally credentials inside XML Export requests.
3. **Clean Audit Trail in TallyPrime Edit Log:** Automated API reads show cleanly under `mcp_readonly` instead of impersonating an Accountant or Owner (`Mx`).
4. **Zero Friction for Employees:** Existing Tally desktop logins (like `store`, `Kiran`, `Anita`, `Mx`) do not map 1-to-1 to Microsoft 365 emails. Keeping user permissions in Entra App Roles means employees only ever use their Microsoft 365 SSO — never typing a second Tally password in chat.

---

## 4. Core Capabilities & Technical Safeguards

### 4.1 Read-Only Financial Reporting & Exports
- **8 Management Workbooks (Excel `.xlsx` & PDF `.pdf`):** `Profit & Loss` (classic Tally T-Account + vertical Schedule + quarterly comparison), `Cash Flow`, `Service Billing`, `Investment`, `M365 Profitability Quarterly`, `IT Security Profitability Quarterly`, `SI & FMS Profitability Quarterly`, and `Expense Sheet Quarterly`.
- **Ad-Hoc Reports & 3-Sheet Ageing:** `Trial Balance` (standard Tally Debit/Credit columns + Group Summary rollup), `Balance Sheet`, `Ledger Account`, `Stock Summary`, `Party Details`, `GSTR-1` / `GSTR-2` / `HSN`, and `Bills Outstanding` (automatically structured into `Party-wise Ageing`, `Bill-wise Ageing` across `0-30`, `31-60`, `61-90`, and `Above 90 Days`, and `Summary`).
- **Strictly Disabled:** Voucher/master creation or modification, `query-database` (raw SQL), `tally-raw-xml-probe`, GUI keystrokes/screenshots, filesystem folder scanning, and automatic Tally restarts.

### 4.2 Infrastructure & Hardening Controls
- **Traffic & Ports:** Public traffic enters solely via Caddy HTTPS (`:443`); Node (`127.0.0.1:3000`) and Tally XML (`127.0.0.1:9000`) remain non-routable loopback services.
- **Session & Download Ownership:** Every `mcp-session-id`, cached DuckDB `tableID`, and `/reports/:id` Excel/PDF download is bound to the signed-in user's Entra `{ tenantId, oid }` — another employee cannot open someone else's report URL.
- **Tally Stability & XML Guards:** 1-at-a-time FIFO queue (`TALLY_XML_MAX_CONCURRENT=1`), HTTP `>= 400` error rejection, bounded XML size (`TALLY_MAX_RESPONSE_BYTES=26214400`), and `<!DOCTYPE` / `<!ENTITY` blocking before XML parsing.
- **Customer Hosting Models (Track A):**
  - **Single-VM Baseline:** Caddy (`:443`), Matrix3D Tally MCP (`127.0.0.1:3000`), and dedicated non-interactive TallyPrime (`127.0.0.1:9000`) on one customer Windows Server VM (lowest latency and cost; Tally port `9000` never crosses a network).
  - **2-VM Split (When Policy Requires):** DMZ VM (`Caddy :443` + `MCP :3000`) connecting over a private VNet/IPsec tunnel to a separate Finance Tally VM (`:9000` restricted strictly to the DMZ VM IP).

---

## 5. Implementation Status & Remaining Sign-Off Gates

| Workstream | Status | Evidence / Next Action |
|---|---|---|
| **Backend (`AccessPolicy` v2 RBAC, PRM Scopes, PDF Engine, FIFO Queue, `<SVUSERNAME>` & XML Guards)** | **Built & Tested Locally** | Compiled (`tsc` exit `0`) and verified with isolated fake-JWKS + fake-Tally tests (`rbac-and-tally-hardening.test.mts`, `entra-auth.test.mts`, `pdf-and-entra-browser.test.mjs`, `reports-http-mcp.test.mjs`; `84/86` passing — the only `2` failures in `attribution.test.mjs` are due to deleted root `LICENSE`/`NOTICE` files pending restore). |
| **Declarative Agent App Package & Setup Guide** | **Ready** | Manifest templates in [`deploy/m365-declarative-agent/`](../deploy/m365-declarative-agent/README.md) and IT checklist in [M365_DECLARATIVE_AGENT_GUIDE.md](deployment/M365_DECLARATIVE_AGENT_GUIDE.md). |
| **Staging Entra & M365 Tenant Configuration** | **UNVERIFIED (Pending IT Call)** | Add Declarative Agent redirect URIs, pre-authorize `ab3be6b7-f5df-413d-ac2d-abf1e3fd9c0b`, create the 4 App Roles, assign pilot emails (`Assignment required = Yes`), confirm M365 Copilot / PAYG eligibility, and provision via VS Code Agents Toolkit. |
| **TallyPrime GOLD `Security List` & Finance UAT** | **UNVERIFIED (Pending Staging UAT)** | Validate all financial reports using a restricted `mcp_readonly` Tally user on an approved sanitized company copy, run multi-role negative tests, restore `LICENSE`/`NOTICE`, and obtain IT + Finance sign-off before production cutover. |
