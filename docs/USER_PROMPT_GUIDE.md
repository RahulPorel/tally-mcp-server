# Tally Assistant — Ready-to-Use User Prompt Guide (Any Company)

Share this guide with any finance, accounts, audit, or management teammate using **Matrix3D Tally Assistant** in Microsoft Teams or Copilot Studio.

> **Tips Before You Ask:**
> - **Any Company Works:** Replace `<Company Name>` with the exact Tally company name you have access to — or **leave out the company name** if only one company is open on the server.
> - **Dates & Financial Years:** You can write a financial year (e.g., `FY 2025-26` or `FY 2026-27`), a quarter (`Q1`, `Q2`, `Q3`, `Q4`), a month, or exact dates (`2026-04-01 to 2027-03-31`).
> - **One Report at a Time:** Ask for **1 report per message** (instead of `"give me all reports"`). This keeps TallyPrime fast and responsive for everyone.
> - **Excel & PDF Included:** Reports return a clean summary in chat plus **Download Excel (.xlsx)** and **Download PDF (.pdf)** links (secured to your own Microsoft 365 account).

---

## 1. Quick Start & Company Status

| What You Want | Copy-Paste Prompt |
|---|---|
| See available companies & welcome menu | `Hi, what companies and reports are available?` |
| List loaded companies in Tally | `List the loaded companies in Tally.` |
| Check Tally connection & mode | `Check Tally status and open accounting period for <Company Name>.` |
| Check company financial year dates | `What is the current accounting period and books start date for <Company Name>?` |

---

## 2. Management Reports (Excel `.xlsx` & PDF `.pdf`)

All 8 built-in management workbooks automatically format tables, formulas, totals, and reconciliation tabs:

| Report | What It Includes | Copy-Paste Prompt |
|---|---|---|
| **Profit & Loss Statement** | Revenue, Direct Cost, Gross Profit, Indirect Expenses, Net Profit, Q1–Q4 comparison & ledger schedule | `Generate the Profit & Loss report for <Company Name> for FY 2026-27.` |
| **Cash Flow Statement** | Operating, Investing, Financing & Contra cash/bank flows with Opening/Closing Cash & Bank reconciliation | `Generate the Cash Flow report for <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Service Billing Report** | Monthly sales/service revenue breakdown, top customers, service ledgers & invoice register | `Generate the Service Billing report for <Company Name> for FY 2026-27.` |
| **Investment Portfolio** | FD, Mutual Fund, Share & Deposit movements (Opening, Additions, Redemptions, Closing) & returns | `Generate the Investment report for <Company Name> for FY 2026-27.` |
| **M365 Profitability (Quarterly)** | Q1–Q4 Microsoft 365 segment revenue, direct cost, gross margin %, opex & net margin % | `Generate M365 Profitability Quarterly for <Company Name> for FY 2026-27.` |
| **IT Security Profitability (Quarterly)** | Q1–Q4 IT Security / Cybersecurity segment revenue, direct cost, margins & opex | `Generate IT Security Profitability Quarterly for <Company Name> for FY 2026-27.` |
| **SI & FMS Profitability (Quarterly)** | Q1–Q4 System Integration & FMS segment profitability & margins | `Generate SI & FMS Profitability Quarterly for <Company Name> for FY 2026-27.` |
| **Expense Sheet (Quarterly)** | Q1–Q4 expense breakdown by primary group, sub-group, and ledger with % share & QoQ change | `Generate Expense Sheet Quarterly for <Company Name> for FY 2026-27.` |

> *Want a list of templates inside chat?* Ask: `What Excel report templates are available?`

---

## 3. Financial Statements & Accounting Structure

| Report / Lookup | What You Get | Copy-Paste Prompt |
|---|---|---|
| **Trial Balance (Excel & PDF)** | Opening Balance (Dr/Cr), Net Debit/Credit, Closing Balance (Dr/Cr) + Group Summary tab | `Export the Trial Balance to Excel and PDF for <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Balance Sheet (Excel & PDF)** | Assets & Liabilities closing balances as on a given date | `Export the Balance Sheet for <Company Name> as of 2027-03-31.` |
| **Profit & Loss (Chat Summary Only)** | Grouped Trading Account (Gross Profit) & Net Profit shown directly in chat | `Show a chat-only Profit & Loss breakdown for <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Chart of Accounts (GL Hierarchy)** | Groups, parent groups, BS/P&L tag, Dr/Cr nature & Gross Profit impact exported to Excel/PDF | `Export the Chart of Accounts for <Company Name> to Excel and PDF.` |

---

## 4. Customer & Vendor Receivables, Payables & Ageing

Outstanding exports generate a **3-tab workbook**: **Party-wise Ageing**, **Bill-wise Ageing** (with `0-30 Days`, `31-60 Days`, `61-90 Days`, `Above 90 Days`), and **Metadata**:

| Report / Lookup | Copy-Paste Prompt |
|---|---|
| **Debtors Ageing (Party-wise & Bill-wise)** | `Give me outstanding debtors list ageing-wise (0-30, 31-60, 61-90, Above 90 days) for <Company Name> as of 2027-03-31.` |
| **Creditors / Payables Ageing** | `Give me outstanding payables (creditors) ageing-wise for <Company Name> as of 2027-03-31.` |
| **Customer Master & Bank/GSTIN Directory** | `Export Sundry Debtors party details (GSTIN, PAN, state, address, bank details) for <Company Name> to Excel.` |
| **Vendor Master Directory** | `Export Sundry Creditors party details for <Company Name> to Excel.` |

---

## 5. Ledgers, Vouchers & Master Lookups

| Lookup | Supported Collections / Details | Copy-Paste Prompt |
|---|---|---|
| **Single Ledger Closing Balance** | Fast exact closing balance (Dr/Cr) as on date | `What is the closing balance of "<Exact Ledger Name>" in <Company Name> as of 2027-03-31?` |
| **Full Ledger Statement (Excel & PDF)** | Voucher-level dates, types, numbers, party, GST amounts, signed amounts & narrations | `Export the ledger account statement for "<Exact Ledger Name>" in <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Search Ledgers / Cost Centres / Masters** | `ledger`, `group`, `vouchertype`, `costcentre`, `costcategory`, `stockitem`, `stockgroup`, `godown`, `unit`, `currency`, `gstin`, `gstclassification` | `Search ledgers containing "HDFC" in <Company Name>.` |
| **List All Masters in a Collection** | Lists exact names from any master type above | `List all voucher types in <Company Name>.` |
| **Find Voucher by Type & Number** | Returns Tally internal `master_id`, date, reference, party, amount & cancelled flag | `Find Sales voucher number "INV-2026-045" in <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Check Payment by UTR / Cheque / Reference** | Checks whether a NEFT UTR, IMPS RRN, RTGS reference, or cheque number is already booked | `Find any live voucher with reference "UTR123456789" in <Company Name>.` |

---

## 6. Inventory & Stock Reports

| Report / Lookup | Copy-Paste Prompt |
|---|---|
| **Stock Summary (Excel & PDF)** | `Export the Stock Summary for <Company Name> from 2026-04-01 to 2027-03-31.` |
| **Single Stock Item Balance** | `What is the closing stock quantity of "<Stock Item Name>" in <Company Name> as of 2027-03-31?` |
| **Stock Item Movement Register (Excel & PDF)** | `Export the stock item account statement for "<Stock Item Name>" in <Company Name> from 2026-04-01 to 2027-03-31.` |

---

## 7. GST Compliance & Reconciliation Exports

| GST Report | What It Covers | Copy-Paste Prompt |
|---|---|---|
| **GSTR-1 Outward Supplies** | Sales, Debit/Credit Notes with B2B/B2C split, party GSTIN, place of supply, CGST/SGST/IGST/Cess | `Export the GSTR-1 outward supplies summary for <Company Name> from 2026-04-01 to 2026-06-30.` |
| **GSTR-2 Inward Supplies (ITC)** | Purchase & Debit/Credit Notes with ITC eligibility & tax amounts for GSTR-2B matching | `Export the GSTR-2 inward supplies summary for <Company Name> from 2026-04-01 to 2026-06-30.` |
| **GST HSN Summary** | HSN code, UQC, quantity, taxable value & tax split for return filing | `Export the GST HSN summary for <Company Name> from 2026-04-01 to 2026-06-30.` |
| **Voucher-Level GST Tax Breakup** | Detailed tax rates & amounts per voucher with narration | `Export GST voucher details for <Company Name> from 2026-04-01 to 2026-06-30.` |
| **Stock Item GST Master Check** | Item HSN codes, GST applicability, Goods/Services type & tax rates | `Export stock item GST configuration details for <Company Name> to Excel.` |

---

## 8. Transaction Classification Review (Audit / Policy Check)

If you also provide or paste your **Accounting Rules** and **Chart of Accounts** (or specify the ledger statement to check), the assistant can inspect voucher narrations and classify postings as **Correct**, **Incorrect** (with suggested ledger + reason), or **Needs Review**:

- **Copy-Paste Prompt:**
  > `Review the ledger transactions for "<Ledger Name>" in <Company Name> from 2026-04-01 to 2026-06-30 against our Accounting Rules and Chart of Accounts, and tell me which entries are Correct, Incorrect, or Needs Review.`

---

## 9. Important Safety & Read-Only Rules

- **100% Read-Only:** The assistant **cannot** create, edit, cancel, or delete vouchers or ledgers, import transactions, change company data, run custom SQL, or restart Tally. Requests to write data will be politely declined.
- **Company Permissions Enforced Automatically:** You can only view companies and download Excel/PDF reports authorized for your Microsoft 365 account. Download links belong strictly to the user who generated them.
- **Educational Mode Note (If Applicable):** If Tally is running in Educational license mode (such as staging test environments), Tally only accepts dates on the `1st`, `2nd`, or `31st` of a month; reports automatically adjust quarter cutoffs or warn you when a licensed Tally server is needed for exact mid-month dates.
