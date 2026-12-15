# Intelligent Excel Reporting & Management Pack

This guide documents the Excel (`.xlsx`) reporting module added to Claudally (`src/xlsx-writer.mts`, `src/reports/*`, `pull/sales-service-register.xml`, `pull/cost-centre-summary.xml`, and `pull/ledger-period-summary.xml`).

## 1. Available MCP Tools & Routing Instructions

1. **`list-excel-report-templates`** (read-only): Lists all 8 built-in management report templates, aliases, and the active mapping configuration source.
2. **`generate-excel-report`** (read-only): Builds a styled, multi-tab, formula-driven `.xlsx` workbook from Tally Prime read-only pulls and returns a concise KPI summary plus an authenticated download link (or local file path in stdio mode).
3. **`export-table-to-excel`** (read-only): Converts any DuckDB cached table (`tableID` from `trial-balance`, `gstr1-summary`, `gstr2-summary`, `ledger-account`, `bills-outstanding`, `stock-summary`, etc.) or validated `SELECT` query into a formatted `.xlsx` workbook with totals.
4. **Server Instructions (`EXCEL_REPORTING_INSTRUCTIONS`)**: Embedded in MCP `initialize` server instructions and `list-excel-report-templates` to guide the AI assistant on when to generate an Excel file vs. answer briefly inline in chat.

## 2. Built-in Management Reports (`reportType`)

| `reportType` | User Request Examples | Workbook Tabs |
|---|---|---|
| `cash_flow` | Cash flow | `Cash Flow Summary`, `Monthly Trend`, `Cash & Bank Balances`, `Voucher Detail`, `Reconciliation` |
| `service_billing` | Service Billing | `Billing Summary`, `Customer Summary`, `Monthly Billing`, `Invoice Register`, `Reconciliation` |
| `profit_and_loss` | Profit & Loss statement, P&L | `Profit & Loss (Tally)` (horizontal T-format), `P&L Statement` (detailed vertical), `Quarterly Comparison`, `Ledger Schedule`, `Reconciliation` |
| `investment` | Investment, FD / MF report | `Investment Summary`, `Transactions`, `Reconciliation` |
| `m365_profitability_quarterly` | M365 Profitability_Quarterly | `Quarterly Profitability`, `Matched Ledgers`, `Unmapped Pool`, (`Cost Centres`), `Reconciliation` |
| `it_security_profitability_quarterly` | IT security Profitability_Quarterly | `Quarterly Profitability`, `Matched Ledgers`, `Unmapped Pool`, (`Cost Centres`), `Reconciliation` |
| `si_fms_profitability_quarterly` | SI & FMS Profitability_Quarterly | `Quarterly Profitability`, `Matched Ledgers`, `Unmapped Pool`, (`Cost Centres`), `Reconciliation` |
| `expense_sheet_quarterly` | Expense sheet_Quarterly | `Quarterly Expense Sheet`, `Group Summary`, `Top Expense Ledgers`, `Reconciliation` |

## 3. Customizing Company Segment & Group Mappings (`report-mappings.json`)

By default, the engine uses built-in Tally group defaults (such as `Cash-in-Hand`, `Bank Accounts`, `Investments`, `Direct Expenses`, `Indirect Expenses`) and keyword/cost-centre defaults for `M365`, `IT Security`, and `SI & FMS`.

To map your exact Tally ledger names, ledger groups, or cost centres without editing code, point `TALLY_REPORT_MAPPINGS_PATH` in `.env` to a JSON file:

```json
{
  "fyStartMonth": 4,
  "includePurchaseInExpenseSheet": false,
  "cashAndBankGroups": ["Cash-in-Hand", "Bank Accounts", "Bank OD A/c"],
  "investmentGroups": ["Investments", "Deposits (Asset)"],
  "segments": {
    "m365": {
      "title": "M365 Profitability (Quarterly)",
      "costCentres": ["M365", "Microsoft 365"],
      "revenueGroups": ["Sales - M365"],
      "revenueLedgers": ["Microsoft 365 Subscription Sales"],
      "directCostGroups": ["Purchase - M365"],
      "directCostLedgers": ["Microsoft CSP License Purchase"],
      "opexLedgers": ["M365 Delivery Team Cost"],
      "sharedOpexAllocationPct": 0
    },
    "it_security": {
      "title": "IT Security Profitability (Quarterly)",
      "costCentres": ["IT Security", "SOC"],
      "revenueGroups": ["Sales - IT Security"],
      "directCostGroups": ["Purchase - IT Security"],
      "opexLedgers": [],
      "sharedOpexAllocationPct": 0
    },
    "si_fms": {
      "title": "SI & FMS Profitability (Quarterly)",
      "costCentres": ["SI & FMS", "FMS"],
      "revenueGroups": ["Sales - SI", "Sales - FMS"],
      "directCostGroups": ["Direct Expenses - FMS"],
      "opexLedgers": [],
      "sharedOpexAllocationPct": 0
    }
  }
}
```

Any P&L ledger not matched to a segment is kept transparently in the **`Unmapped Pool`** sheet and reconciled back to Company Net Profit on the **`Reconciliation`** sheet so nothing is silently dropped or guessed.

## 4. Secure Download Delivery (`REPORT_DOWNLOAD_AUTH`)

In HTTP mode (`dist/server.mjs`), generated `.xlsx` files are stored in a bounded in-memory `ReportStore` (default: 15-minute TTL, max 50 files, max 50 MB) and served via `GET /reports/:reportId`:

* **`REPORT_DOWNLOAD_AUTH=session-or-password` (default):** Accepts an OAuth Bearer token or an `HttpOnly` signed browser cookie (`tally_report_auth`) obtained by submitting the server `PASSWORD` at `/reports/auth`. Leaking a URL in chat logs does not grant anonymous access.
* **`REPORT_DOWNLOAD_AUTH=signed-token`:** 1-click HMAC-SHA256 expiring URLs (`?token=...`) bound to `reportId` and `expiresAt` with an ephemeral per-process secret (`ReportStore`). Recommended for smooth 1-click browser downloads when external users already authenticate to MCP. Links remain reusable within their TTL window so chat link-previewers / Defender Safe Links do not invalidate a link before the user clicks it.

Hardening details in `src/http-app.mts`:
- Disallowed or `null` browser `Origin` headers omit `Access-Control-Allow-Origin` (`callback(null, false)`) instead of throwing a 500 `CORS: Origin not allowed` error on `<form>` POSTs (`/reports/auth`).
- `/reports/*` responses set `Cache-Control: no-store, private`, `Referrer-Policy: no-referrer`, and `X-Robots-Tag: noindex, nofollow`, and `/reports/:reportId` is protected by a dedicated IP rate limiter (`REPORT_RATE_LIMIT_MAX`, default `60`).
- Browser navigations (`Accept: text/html`) hitting expired/invalid links receive a clean HTML error page instead of raw JSON; unhandled HTTP errors return sanitized status JSON without stack traces.

If Cloudflare Bot Fight Mode / WAF challenges browser or client calls on `tally.rahulporel.com`, ensure `/reports/*` is included in your Cloudflare WAF Skip rule alongside `/mcp`, `/register`, `/authorize`, `/token`, and `/.well-known/*`.

## 5. Roadmap to True In-Chat Microsoft 365 Experience

MCP tool outputs in Copilot Studio return structured text/JSON, so raw `downloadUrl` links open in a browser tab rather than rendering a native OneDrive/Teams file preview card. Moving from 1-click external downloads to an in-chat Microsoft 365 experience does not require changing Tally accounting logic:

1. **Copilot Studio Agent Flow (Power Automate) + OneDrive/SharePoint + Adaptive Card (no server Entra secrets needed):**
   - Copilot calls `generate-excel-report` -> receives `downloadUrl` and `fileName` (do not pass large base64 files through LLM prompt context).
   - A Copilot Studio Agent Flow downloads the `.xlsx` binary via HTTPS from `downloadUrl` (add Authorization or keep short-lived `signed-token`), saves it to the signed-in user's OneDrive for Business or a SharePoint library, and obtains `webUrl`.
   - Optional PDF conversion in Microsoft 365: use OneDrive's built-in PDF conversion (`Convert file`) or Microsoft Graph `content?format=pdf` on the uploaded item without adding local Chromium/LibreOffice dependencies.
   - Return a Copilot Studio Adaptive Card (schema version 1.5 for Teams compatibility) with `Action.OpenUrl` pointing to the SharePoint/OneDrive `webUrl` (encoding `{`/`}` if present) so files open inline in Excel Online / Teams with Microsoft 365 SSO.
2. **Server-side Microsoft Graph Upload (alternative if an Azure App Registration is approved):**
   - Upload generated buffers directly via Graph `PUT` (`Files.ReadWrite` / site drive) and return the SharePoint `webUrl` directly in `downloadUrl`. Requires explicit IT/Azure approval and credentials management.
3. **Production Security Prerequisites (per `AGENTS.md` / `MODULAR_CLAUDALLY_PLAN.md`):**
   - Replace shared password OAuth with per-employee Microsoft Entra ID authorization, restrict tools at registration (review-only profile, disabling `query-database`/write/GUI tools), and migrate off quick tunnels to the Windows Service + Caddy target architecture before production rollout.

## 6. Verification Record

- **Code + Unit Tests (`2026-12-15`):** Verified via `node .\node_modules\typescript\bin\tsc` and isolated `node --test` (`CLAUDALLY_STATE_DIR` temp folder, `READONLY_MODE=true`, `ENABLE_GUI_CONTROL=false`, `TALLY_PORT=1`) across `reports-http-mcp`, `http-auth`, `xlsx-writer`, `reports-calculators`, and `attribution` suites.
- **Live Copilot Studio + Cloudflare Tunnel end-to-end 1-click download (`signed-token`) + Educational vs Commercial FY check:** `UNVERIFIED` until the running `dist/server.mjs` process is restarted with the updated `.env` and `dist/http-app.mjs` and re-tested in Copilot Studio.
