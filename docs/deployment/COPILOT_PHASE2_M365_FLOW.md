# Phase 2: In-Chat M365 Experience (OneDrive / SharePoint + On-Demand PDF)

**Status:** Backend `GET /reports/{reportId}` (`entra-bearer`, owner `oid` check, and Landscape `fitToWidth="1"` print page setup in [xlsx-writer.mts](../../src/xlsx-writer.mts)) is already live on the Staging VM. Power Platform Custom Connector & Copilot Studio Agent Flow setup below requires tenant execution (**UNVERIFIED** live in tenant until created and tested).

> [!IMPORTANT]
> When promoting from Staging (`tally.rahulporel.com`) to Production (`tally.matrix3d.com`), update the Custom Connector **Host** and **OAuth 2.0 Client ID / Tenant ID / Scope** to the Production Entra App Registration. Never commit secrets into this repository.

---

## Why This Works Without Weakening `entra-jwt`

1. Copilot Studio calls `generate-excel-report` (or `export-table-to-excel`) over `/mcp` using the signed-in employee's Entra token.
2. The server generates the `.xlsx` in RAM (15-minute TTL, tagged with `ownerOid = principal.objectId`) and returns `reportId`, `fileName`, KPI `summary`, and `warnings`.
3. Instead of showing the raw API URL (`/reports/{reportId}`) in chat, Copilot Studio invokes an **Agent Flow (`Deliver Tally Report`)** running under the **end user's credentials**:
   - Calls your **Matrix3D Tally Report Download** Custom Connector (`GET /reports/{reportId}` with the user's Entra Bearer token).
   - Saves the `.xlsx` into the user's **OneDrive for Business** (`/Tally Reports/<reportId>_<fileName>` — adding `<reportId>_` avoids `423 Locked` errors if a previous workbook is still open in Excel Online).
   - Optionally converts the saved `.xlsx` to **PDF** via OneDrive's native **`Convert file`** action and saves the `.pdf` alongside it.
   - Creates view links (`Create share link`) and returns `excelWebUrl` and `pdfWebUrl` back to chat so reports open natively in Excel Online / Teams / PDF Viewer via Microsoft 365 SSO.

---

## Step 1 — Import the Power Platform Custom Connector

1. Open **[https://make.powerapps.com](https://make.powerapps.com)** (select the **same Environment** as your Copilot Studio agent).
2. Go to **More -> Discover all -> Custom connectors** (or **Custom connectors** in the left menu) -> **+ New custom connector -> Import an OpenAPI file**.
3. Give it connector name **`Matrix3D Tally Report Download`** and upload [tally-report-download.swagger.json](./tally-report-download.swagger.json).
4. On **1. General**: confirm **Scheme** = `HTTPS`, **Host** = `tally.rahulporel.com`, **Base URL** = `/`.
5. On **2. Security**:
   - **Authentication type:** `OAuth 2.0`
   - **Identity Provider:** **`Generic Oauth 2`** *(use `Generic Oauth 2` rather than legacy `Azure Active Directory` so Power Platform strictly uses v2.0 endpoints matching `requestedAccessTokenVersion: 2`)*
   - **Client ID:** `5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`
   - **Client secret:** `<paste your rotated Tally-MCP-Staging Client Secret Value>`
   - **Authorization URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/authorize`
   - **Token URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/token`
   - **Refresh URL:** `https://login.microsoftonline.com/48af3af8-817e-42f2-b1e6-a7407e682b7e/oauth2/v2.0/token`
   - **Scope:** `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read offline_access`
6. Click **Create connector** -> copy the newly generated **Redirect URL** shown at the bottom of **2. Security**.
7. Add that exact URL as an additional **Web -> Redirect URI** inside **Microsoft Entra Admin Center -> `Tally-MCP-Staging` -> Authentication -> Web**, and click **Save**.
8. Wait ~20 seconds, then go to **5. Test** on the Custom Connector -> **+ New connection** -> sign in with your `@matrix3d.com` user. *(You can verify it by running a fresh `generate-excel-report` in Copilot Studio to grab a live `reportId` and passing that `reportId` into **Test operation** -> expect HTTP `200 OK` binary.)*

---

## Step 2 — Build the Copilot Studio Agent Flow (`Deliver Tally Report`)

1. Open your agent in **Copilot Studio -> Flows -> + New agent flow**.
2. Name it **`Deliver Tally Report`**.
3. Configure **Trigger (`When an agent calls the flow`)** with 3 inputs:
   - `reportId` (**Text** — required: *"The reportId returned by generate-excel-report or export-table-to-excel"*)
   - `fileName` (**Text** — required: *"The fileName returned by generate-excel-report or export-table-to-excel"*)
   - `includePdf` (**Boolean** — optional/required: *"Set true to also convert the workbook to PDF"*)
4. **Action 1 — `Initialize variable` (`varPdfUrl`):**
   - **Name:** `varPdfUrl`, **Type:** `String`, **Value:** *(leave blank)*
5. **Action 2 — `Matrix3D Tally Report Download` -> `Download Generated Excel Workbook` (`DownloadReportWorkbook`):**
   - `reportId`: use the Dynamic content picker (`/` key) to select **`reportId`** from the trigger.
6. **Action 3 — `OneDrive for Business` -> `Create file` (Excel):**
   - **Folder Path:** `/Tally Reports`
   - **File Name:** pick **`reportId`**, type `_`, then pick **`fileName`** from Dynamic content *(prevents `423 Locked` errors if a previous report is open in Excel Online)*.
   - **File Content:** pick **`Body`** from Action 2 (`DownloadReportWorkbook`).
7. **Action 4 — `OneDrive for Business` -> `Create share link` (Excel):**
   - **File:** pick **`Id`** from Action 3 (`Create file`).
   - **Link type:** `View`
   - **Link scope:** `People in your organization` *(switch Actions 3–4 to a restricted **SharePoint** Document Library later if Production reports must stay limited to a specific Finance folder)*
8. **Action 5 — `Condition` (`includePdf` is equal to `true`):**
   - Inside **True** branch:
     1. **`OneDrive for Business` -> `Convert file`:**
        - **File:** pick **`Id`** from Action 3 (`Create file`)
        - **Target type:** `PDF`
     2. **`OneDrive for Business` -> `Create file` (PDF):**
        - **Folder Path:** `/Tally Reports`
        - **File Name:** pick **`File name`** output from `Convert file`
        - **File Content:** pick **`File content`** output from `Convert file`
     3. **`OneDrive for Business` -> `Create share link` (PDF):**
        - **File:** pick **`Id`** from the PDF `Create file` step
        - **Link type:** `View`
        - **Link scope:** `People in your organization`
     4. **`Set variable` (`varPdfUrl`):**
        - **Name:** `varPdfUrl`, **Value:** pick **`Web URL`** from the PDF `Create share link` step.
9. **Action 6 — `Respond to the agent`:**
   - `excelWebUrl` (**Text**): pick **`Web URL`** from Action 4 (Excel `Create share link`)
   - `pdfWebUrl` (**Text**): pick **`varPdfUrl`** from Variables
10. Save and **Publish** the Agent Flow, and verify its **Run-only users / Connections** are set to **Provided by run-only user** for both **Matrix3D Tally Report Download** and **OneDrive for Business**.

---

## Step 3 — Update Copilot Studio Agent **Tools** & **Section 4 Instructions**

1. In **Copilot Studio -> your Agent -> Tools -> + Add tool -> Flow**, add **`Deliver Tally Report`**.
2. Replace **Section 4** of your agent's **Instructions** with:

```text
4. Excel Reports, PDF Delivery & OneDrive Upload
- Always call `generate-excel-report` immediately whenever the user asks for `Cash flow`, `Service Billing`, `Profit & Loss` (unless they explicitly ask for a chat-only ledger breakdown via `profit-loss`), `Investment`, `M365 Profitability_Quarterly`, `IT security Profitability_Quarterly`, `SI & FMS Profitability_Quarterly`, or `Expense sheet_Quarterly`, OR whenever they ask for an Excel (`.xlsx`) or PDF report. Use `list-excel-report-templates` if a template ID or mapping is unclear.
- When the user asks to export `trial-balance`, `balance-sheet`, `ledger-account`, `bills-outstanding`, `stock-summary`, `gstr1-summary`, `gstr2-summary`, `gst-hsn-summary`, or `chart-of-accounts` to Excel/PDF (or when a returned table exceeds 20 rows), obtain its `tableID` and call `export-table-to-excel` directly.
- Immediately after `generate-excel-report` or `export-table-to-excel` returns `reportId` and `fileName`, call the `Deliver Tally Report` flow with `reportId`, `fileName`, and `includePdf: true` (or `false` only if the user explicitly says Excel-only). Never share raw `https://.../reports/...` API links in chat.
- Present the heading (report name, company, period), a compact Summary table from returned `summary` fields only, any `warnings` (such as Tally Educational mode date restrictions), and clickable OneDrive links from the flow (`Open Excel (.xlsx)` using `excelWebUrl` and `Open PDF (.pdf)` using `pdfWebUrl` when returned).
```

---

## Verification Checklist (Mark Verified Only After Live Tenant Execution)

1. `P&L` / `M365 Profitability_Quarterly` / `Cash Flow` prompt returns KPI summary + **Open Excel (.xlsx)** + **Open PDF (.pdf)** links in chat.
2. Clicking **Open Excel (.xlsx)** opens directly in Excel Online / Teams without prompting for another password or showing `401`.
3. Clicking **Open PDF (.pdf)** opens a readable landscape-fitted PDF inside OneDrive / Teams.
4. Negative check: a second Entra user trying another user's `reportId` against `GET /reports/{reportId}` receives `HTTP 403 Forbidden` (verified locally in `src/entra-auth.test.mts`; **UNVERIFIED** live in tenant until second tester runs).
