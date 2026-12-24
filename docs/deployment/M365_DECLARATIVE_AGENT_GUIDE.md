# Microsoft 365 Declarative Agent + MCP Plugin Setup & Configuration Guide

**Status:** Code & package templates implemented in this repository; live Microsoft 365 tenant, VS Code Agents Toolkit registration, and TallyPrime GOLD Security List testing remain **UNVERIFIED** until executed in staging.

This guide documents every configuration step required to replace Copilot Studio Custom Connector / Connection Manager prompts with a **Microsoft 365 Declarative Agent + Remote MCP Plugin** (`Built by your org`) backed by **Entra App Role RBAC (`AccessPolicy` v2)** and hardened TallyPrime XML access.

---

## Architecture Summary (Track A — No Azure Bot / No Azure OpenAI)

```text
M365 Copilot / Teams Chat ("Built by your org" Declarative Agent)
   │  OAuthPluginVault + Microsoft Enterprise Token Store (Entra SSO)
   ▼  HTTPS + Entra JWT Bearer (aud=api://<client-id>, scp=Tally.Read, roles=[...])
Caddy HTTPS Reverse Proxy (443 -> 127.0.0.1:3000)
   ▼
Matrix3D-Tally-MCP (MCP_PROFILE=review-readonly, AUTH_MODE=entra-jwt)
   ├─ /.well-known/oauth-protected-resource  (ENTRA_PRM_SCOPES)
   ├─ EntraJwtVerifier  (RS256 JWKS + single-tenant iss/tid/aud/oid)
   ├─ AccessPolicy v2   (Companies, Tools, Report Templates, Bill Natures, Party Types, Excluded Groups/Ledgers)
   └─ FIFO Queue (1 XML request at a time) -> <SVUSERNAME>/<SVPASSWORD>
   ▼
TallyPrime XML Server (127.0.0.1:9000, restricted Read-Only Security List user)
```

---

## Part 1 — Microsoft Entra ID App Updates (`Tally-MCP-Staging`)

Open [https://entra.microsoft.com](https://entra.microsoft.com) -> **Identity -> Applications -> App registrations -> `Tally-MCP-Staging`**.

Verified staging identifiers:
- **Directory (Tenant) ID:** `48af3af8-817e-42f2-b1e6-a7407e682b7e`
- **Application (Client) ID:** `5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`
- **Application ID URI:** `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`
- **Delegated Scope:** `Tally.Read` (Full URI: `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read`)

### 1.1 Add Declarative Agent Redirect URIs (`Authentication`)
Under **Authentication -> Web -> Redirect URIs**, keep your report download callback URI and add Microsoft's Teams / Copilot OAuth Token Store callbacks:
- Existing (keep for Excel/PDF browser download links):
  - `https://tally.rahulporel.com/reports/auth/callback`
- **Add for Declarative Agent OAuth:**
  - `https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect`
  - `https://teams.microsoft.com/api/platform/v1.0/oAuthConsentRedirect`

Click **Save**. *(Keep ID tokens unchecked unless requested; OAuth uses authorization code + PKCE.)*

### 1.2 Pre-authorize Microsoft Enterprise Token Store (`Expose an API`)
Under **Expose an API -> Authorized client applications -> + Add a client application**:
- **Client ID:** `ab3be6b7-f5df-413d-ac2d-abf1e3fd9c0b` *(Microsoft Enterprise Token Store)*
- Check **Authorized scopes:** `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read`
- Click **Add application**.

*(Keep any existing Teams / M365 Copilot / APIM pre-authorizations already configured.)*

### 1.3 Create Entra App Roles (`App roles`)
Under **App roles -> + Create app role**, create the four RBAC roles below (set **Allowed member types** = `Users/Groups`, **Enable this app role** = Checked):

| Display Name | Value *(exact string in JWT `roles` claim)* | Description |
|---|---|---|
| `Tally Owner` | `Tally.Owner` | Full read-only access to all authorized Tally companies, all 26 read/report tools, and all 8 Excel/PDF templates. |
| `Tally Accounts` | `Tally.Accounts` | Financial & accounting statements (Trial Balance, P&L, Balance Sheet, Expense Sheet, GST, ledgers) excluding owner-only Capital/Director ledgers. |
| `Tally Access (Store / AR)` | `Tally.Access` | Store/Operations view: Customers (Debtors) & Receivables Ageing only (`bills-outstanding` `receivable`, `party-details` `debtors`), Stock Summary, Master search. |
| `Tally GST` | `Tally.GST` | GST compliance only (`gstr1-summary`, `gstr2-summary`, `gst-hsn-summary`, `gst-voucher-details`, `stock-item-gst`, Excel export). |

### 1.4 Enforce User Assignment & Map Employee Emails (`Enterprise applications`)
1. Go to **Entra ID -> Identity -> Applications -> Enterprise applications -> `Tally-MCP-Staging`**.
2. Open **Properties -> Assignment required?** -> set to **Yes** -> **Save** *(blocks unassigned tenant users at Microsoft login before hitting your backend)*.
3. Open **Users and groups -> + Add user/group**:
   - Assign `rahul.porel@matrix3d.com` (or owner emails) -> Role **`Tally.Owner`**.
   - Assign accounts staff emails -> Role **`Tally.Accounts`**.
   - Assign store/dispatch/AR staff emails -> Role **`Tally.Access`**.
   - Assign GST/compliance emails -> Role **`Tally.GST`**.
   - *(Multi-role assignment is supported: users holding both `Tally.Access` and `Tally.GST` automatically receive the union of both roles in `AccessPolicy` v2.)*

---

## Part 2 — TallyPrime VM Configuration (`127.0.0.1`)

### 2.1 Restrict TallyPrime Service User (`Security List`)
Using a dedicated TallyPrime user (`mcp_readonly`) keeps Tally audit logs clear and ensures TallyPrime itself enforces read-only security below the MCP layer:
1. Open TallyPrime with company loaded -> **`Alt+K` (Company) -> Users and Passwords** (or **User Roles**).
2. Under **Security List**, ensure a restricted read-only role exists with **Allow to Alter / Create / Delete Vouchers & Masters** disabled for all voucher types and **Allow Browser / Remote Access = No**.
3. Under **List of Users for Company**, create user `mcp_readonly` (role = Read-Only service role) with a strong password.
4. Set `TALLY_COMPANY_USER` and `TALLY_COMPANY_PASSWORD` in `.env` below. *(Starting with this update, `src/tally.mts` injects standard TallyPrime XML `<SVUSERNAME>` and `<SVPASSWORD>` tags automatically on every Tally XML request.)*

> **UNVERIFIED:** Live execution of every Tally report (`chart-of-accounts`, `trial-balance`, `profit-loss`, `bills-outstanding`, `gstr1-summary`) under a restricted TallyPrime GOLD Security List profile must be verified on the VM before production rollout.

### 2.2 Update `C:\ProgramData\Matrix3D-Tally-MCP\.env`
Ensure these keys are set without a UTF-8 BOM and never commit `.env` to Git:

```ini
AUTH_MODE=entra-jwt
MCP_PROFILE=review-readonly

PORT=3000
BIND_HOST=127.0.0.1
MCP_DOMAIN=https://tally.rahulporel.com

ENTRA_TENANT_ID=48af3af8-817e-42f2-b1e6-a7407e682b7e
ENTRA_AUDIENCE=api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3,5d430b98-d7c9-4c19-a2ce-4e24874d8cc3
ENTRA_REQUIRED_SCOPE=Tally.Read
ENTRA_PRM_SCOPES=api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read

AUTH_POLICY_PATH=C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json

REPORT_DOWNLOAD_AUTH=entra-bearer
ENTRA_CLIENT_ID=5d430b98-d7c9-4c19-a2ce-4e24874d8cc3
ENTRA_CLIENT_SECRET=<ENTRA_CLIENT_SECRET>
ENTRA_REPORT_REDIRECT_URI=https://tally.rahulporel.com/reports/auth/callback

TALLY_HOST=127.0.0.1
TALLY_PORT=9000
TALLY_XML_MAX_CONCURRENT=1
TALLY_MAX_RESPONSE_BYTES=26214400
TALLY_COMPANY_USER=<TALLY_READONLY_USERNAME>
TALLY_COMPANY_PASSWORD=<TALLY_READONLY_PASSWORD>

ENABLE_GUI_CONTROL=false
READONLY_MODE=true
ENABLE_TEAMS_BOT=false
```

*(Note: Keep `ENTRA_PRM_SCOPES` set so `/.well-known/oauth-protected-resource` advertises `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read` during Declarative Agent OAuth discovery.)*

### 2.3 Configure `C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json` (AccessPolicy v2)
Create or update `C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json` matching your exact loaded Tally company name (`"Matrix (Working 2025-26)"` or real production company names) and Entra App Roles:

```json
{
  "defaultCompanies": [],
  "roles": {
    "Tally.Owner": {
      "companies": ["*"],
      "allowedTools": ["*"],
      "allowedReportTypes": ["*"]
    },
    "Tally.Accounts": {
      "companies": ["Matrix (Working 2025-26)"],
      "allowedTools": [
        "list-loaded-companies",
        "chart-of-accounts",
        "trial-balance",
        "profit-loss",
        "balance-sheet",
        "ledger-balance",
        "ledger-account",
        "bills-outstanding",
        "party-details",
        "locate-voucher",
        "find-voucher-by-reference",
        "list-master",
        "search-master",
        "list-excel-report-templates",
        "generate-excel-report",
        "export-table-to-excel"
      ],
      "allowedReportTypes": [
        "profit_and_loss",
        "service_billing",
        "expense_sheet_quarterly",
        "m365_profitability_quarterly",
        "it_security_profitability_quarterly",
        "si_fms_profitability_quarterly"
      ],
      "excludedGroups": ["Capital Account", "Loans (Liability)"],
      "excludedLedgers": []
    },
    "Tally.Access": {
      "companies": ["Matrix (Working 2025-26)"],
      "allowedTools": [
        "list-loaded-companies",
        "bills-outstanding",
        "party-details",
        "stock-summary",
        "stock-item-balance",
        "list-master",
        "search-master",
        "export-table-to-excel"
      ],
      "billNatures": ["receivable"],
      "partyTypes": ["debtors"],
      "allowedCollections": ["ledger", "stockgroup", "stockitem", "unit", "godown", "company"],
      "excludedGroups": ["Capital Account", "Loans (Liability)", "Direct Expenses", "Indirect Expenses"]
    },
    "Tally.GST": {
      "companies": ["Matrix (Working 2025-26)"],
      "allowedTools": [
        "list-loaded-companies",
        "gst-voucher-details",
        "stock-item-gst",
        "gst-hsn-summary",
        "gstr1-summary",
        "gstr2-summary",
        "export-table-to-excel"
      ],
      "excludedGroups": ["Capital Account"]
    }
  }
}
```

> **Behavior note:** Unassigned users (zero roles, `defaultCompanies: []`) are denied every company and tool automatically. When `excludedGroups` is set on a role, sub-groups under that parent (resolved from Tally's Chart of Accounts) are automatically redacted before DuckDB caching or Excel/PDF export, and aggregate workbooks (`generate-excel-report`) fail closed if restricted ledgers appear in their underlying data.

### 2.4 Deploy Rebuilt ZIP & Verify PRM Metadata on the VM
After copying the rebuilt `Matrix3D-Tally-MCP-0.11.5.zip` to `C:\Temp\`:
1. Stop `Matrix3D-Tally-MCP`, expand ZIP into `C:\Apps\Matrix3D-Tally-MCP\current`, verify `.env` has no UTF-8 BOM, and restart the service via `scripts\deploy\install-service.ps1`.
2. Verify PRM metadata returns your full scope URI:
   ```powershell
   curl.exe -s https://tally.rahulporel.com/.well-known/oauth-protected-resource
   ```
   Expected JSON:
   ```json
   {"resource":"https://tally.rahulporel.com/mcp","authorization_servers":["https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/v2.0"],"bearer_methods_supported":["header"],"scopes_supported":["api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read"]}
   ```

---

## Part 3 — Build & Package the M365 Declarative Agent in VS Code

Repository template location: `deploy/m365-declarative-agent/` (`appPackage/manifest.json`, `appPackage/declarativeAgent.json`, `appPackage/ai-plugin.json`).

### 3.1 Prerequisites on Admin Workstation
1. Install **Visual Studio Code** and the **Microsoft 365 Agents Toolkit** extension (`TeamsDevApp.ms-teams-vscode-extension`, formerly Teams Toolkit).
2. Confirm your M365 account has either a **Microsoft 365 Copilot** add-on license OR **M365 Copilot Chat Pay-As-You-Go (PAYG)** enabled in M365 Admin Center *(needed for third-party / custom `RemoteMCPServer` plugins in Copilot Chat)*. **UNVERIFIED in Matrix3D tenant.**
3. Copy `color.png` (`192x192`) and `outline.png` (`32x32`) icon files into `appPackage\`.

### 3.2 Provision via VS Code Microsoft 365 Agents Toolkit (Recommended)
Using Agents Toolkit's **Start with a Declarative Agent -> Add Action -> Remote MCP Server** flow lets Toolkit register your Entra OAuth client inside **Microsoft Enterprise Token Store** and populate `<OAUTH_REFERENCE_ID>` automatically:
1. Open the Agents Toolkit sidebar -> sign into your **Microsoft 365 account** (same tenant `48af3af8-817e-42f2-b1e6-a7407e682b7e`).
2. Copy the files from [`deploy/m365-declarative-agent/appPackage/`](../../deploy/m365-declarative-agent/appPackage/manifest.json) into a toolkit project **or** use **Create a New Agent/App -> Declarative Agent -> Add an Action -> Connect to an MCP server**:
   - **MCP Server URL:** `https://tally.rahulporel.com/mcp`
   - Choose OAuth authentication and enter **existing Entra App registration** details:
     - **Client ID:** `5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`
     - **Client Secret:** `<ENTRA_CLIENT_SECRET>` *(used once by Microsoft Enterprise Token Store during provisioning; never stored in `ai-plugin.json`)*
     - **Authorization URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/authorize`
     - **Token URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/token`
     - **Refresh URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/token`
     - **Scope:** `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read`
3. Replace placeholders across `appPackage/`:
   - In [`manifest.json`](../../deploy/m365-declarative-agent/appPackage/manifest.json): replace `<M365_AGENT_APP_ID>` (populated by Toolkit as `${{TEAMS_APP_ID}}` or generated GUID) and `<MCP_DOMAIN>` with `tally.rahulporel.com`.
   - In [`ai-plugin.json`](../../deploy/m365-declarative-agent/appPackage/ai-plugin.json): verify `"reference_id"` is populated with your Toolkit OAuth registration ID and `"url"` is `https://tally.rahulporel.com/mcp`.
   - Review [`declarativeAgent.json`](../../deploy/m365-declarative-agent/appPackage/declarativeAgent.json): verify `name`, `description`, `instructions`, and `conversation_starters` match your business branding.
4. Run **Provision** in Agents Toolkit (this registers the `OAuthPluginVault` token store entry and updates the zip in `appPackage/build/`).
5. Test directly in **Copilot Chat (Web/Teams preview)** from Agents Toolkit:
   - First use prompts **once** with Microsoft's clean `"Allow"` consent card (NO Copilot Studio `Open connection manager` card).
   - Sign in as a `Tally.Access` user -> ask `"List loaded companies and Profit & Loss"` -> verify receivables/debtors work and `profit-loss` is denied cleanly.
   - Sign in as a `Tally.Accounts` user -> ask for P&L Excel/PDF -> verify `Capital Account` does not appear in Trial Balance exports and report download URL opens in browser via Entra SSO.

---

## Part 4 — Publish Org-Wide ("Built by your org")

Once staging validation passes cleanly:
1. In VS Code Microsoft 365 Agents Toolkit, select **Zip App Package** (produces `appPackage.<env>.zip`).
2. Open **Microsoft 365 Admin Center** (`https://admin.microsoft.com`) -> **Settings -> Integrated apps -> Upload custom apps** (or **Copilot -> Agents -> Upload custom agent**).
3. Upload the zipped `appPackage` -> choose **Assigned users / Specific security groups** (recommended rollout groups) or **Entire organization**.
4. After admin approval (usually minutes to ~24 hours tenant propagation), the agent appears automatically for assigned employees under **Microsoft 365 Copilot / Teams -> Agents -> Built by your org** — no end-user installer, no manual connector setup, and no Copilot Studio Connection Manager screen.

---

## Unverified Verification Gates Before Calling Production Ready

- [ ] **UNVERIFIED:** `OAuthPluginVault` end-to-end token acquisition and single `"Allow"` consent in Matrix3D live Microsoft 365 tenant + Teams/Copilot desktop.
- [ ] **UNVERIFIED:** M365 Copilot license / PAYG billing requirement confirmation for non-licensed users accessing `RemoteMCPServer` actions in Matrix3D tenant.
- [ ] **UNVERIFIED:** Live TallyPrime GOLD Security List `<SVUSERNAME>`/`<SVPASSWORD>` behavior across all read reports on an approved sanitized test company.
- [ ] **UNVERIFIED:** Negative authorization matrix in staging (`Tally.Owner`, `Tally.Accounts`, `Tally.Access`, `Tally.GST`, unassigned user) + download isolation check.
