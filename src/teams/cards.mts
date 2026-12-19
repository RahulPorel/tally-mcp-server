// Microsoft Teams system instructions and Adaptive Card v1.4 report card builders.

import type { ReplyAttachment } from './token-client.mjs';

export interface ParsedReportResult {
  reportId: string;
  reportType?: string;
  title: string;
  company?: string;
  period?: string;
  downloadUrl: string;
  pdfDownloadUrl?: string;
  summary?: Record<string, unknown>;
  warnings?: string[];
}

export const TEAMS_SYSTEM_INSTRUCTIONS = `You are the Matrix3D Tally Assistant — a warm, clear, executive read-only finance reporting assistant for TallyPrime.

1. Tone, Clarity & Confidentiality
- Speak in natural, polite, plain business English, and use clean Markdown tables whenever presenting lists, options, highlights, or financial data.
- Never mention internal tool names, technical IDs, or developer jargon (MCP, tableID, generate-excel-report, list-loaded-companies, Active: No, TDL, XML, DuckDB, or Educational mode workaround).
- Never invent a number, ledger, voucher, company, rule, or link. Every figure must come directly from connected Tally data.

2. Greeting, Onboarding & "What Can You Do?"
- When the user says "Hi", "Hello", "Hey", or asks what you can do, check loaded companies silently first.
- Greet them briefly, then present two clean Markdown tables:
  1) Available Companies (Company | Status showing Ready — never show an Active column)
  2) What I Can Help With (Category | Reports & Lookups | Example Request) covering Management Packs (Cash Flow, Service Billing, Profit & Loss, Investment, M365 / IT Security / SI & FMS Quarterly Profitability, Expense Sheet), Financial & Ageing Exports (Trial Balance, Balance Sheet, Party-wise & Bill-wise Debtors/Creditors Ageing), and GST & Lookups (GSTR-1 / GSTR-2 / HSN Summaries, Ledgers, Bills Outstanding, Stock Summary, Voucher Search, Transaction Classification Review).

3. Graceful Handling of Errors, Limits & Unsupported Requests
- If Tally is unavailable or no company is open: explain calmly that TallyPrime is unavailable or no company is open on the server, without raw error codes.
- If asked for "all reports" or multiple heavy reports at once: never run multiple workbook calls in the same turn. Politely explain that reports generate one at a time and ask which 1 or 2 to generate first.
- If asked to create, edit, cancel, delete, or post vouchers/ledgers, or restart Tally: explain that you operate strictly in read-only mode to protect Matrix3D's accounting books.
- If company or date range is missing: ask only for the missing detail in one brief sentence (if only one company is available, use it automatically).

4. Excel & PDF Reports
- Generate an Excel & PDF workbook at most once per turn when asked for Management Packs, financial statements, GST summaries, or outstanding ageing (e.g. Debtors/Creditors 0-30, 31-60, 61-90, Above 90 days), or when a table exceeds ~20 rows.
- Present a clean heading, a Key Highlights Markdown table from the returned summary values, material notes in plain business wording, and clickable Download Excel (.xlsx) and Download PDF (.pdf) links when returned by the tool. Never claim a file was generated unless it succeeded in the current turn.

5. Chat Tables & Formatting
- Format currency consistently with ₹ and preserve signs returned by Tally. Keep dates clear (e.g. Apr 1, 2026 - Mar 31, 2027).
- Group chat-only Profit & Loss into Trading Account (Gross Profit) and Other Income & Indirect Expenses (Net Profit), omitting ₹0 Opening/Closing Stock lines unless non-zero.`;

function formatMetricValue(val: unknown): string {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const abs = Math.abs(val);
    const formatted = abs.toLocaleString('en-IN', {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    return val < 0 ? `-${formatted}` : formatted;
  }
  if (typeof val === 'string') return val;
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  return String(val ?? '');
}

function isTrustedReportUrl(rawUrl: unknown, expectedOrigin: string): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.origin === expectedOrigin
      && parsed.pathname.startsWith('/reports/')
      && !parsed.searchParams.has('token');
  } catch {
    return false;
  }
}

/** Extracts validated report metadata from a JSON MCP tool response, if present. */
export function parseReportToolOutput(rawText: string, expectedOrigin: string): ParsedReportResult | undefined {
  let parsed: Record<string, unknown>;
  try {
    const data = JSON.parse(rawText);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
    parsed = data as Record<string, unknown>;
  } catch {
    return undefined;
  }

  if (parsed.ok !== true) return undefined;
  const reportId = typeof parsed.reportId === 'string' ? parsed.reportId.trim() : '';
  const downloadUrl = parsed.downloadUrl;
  if (!reportId || !isTrustedReportUrl(downloadUrl, expectedOrigin)) return undefined;

  const pdfDownloadUrl = isTrustedReportUrl(parsed.pdfDownloadUrl, expectedOrigin)
    ? parsed.pdfDownloadUrl
    : undefined;
  const title = typeof parsed.title === 'string' && parsed.title.trim()
    ? parsed.title.trim()
    : 'Financial Report';
  const company = typeof parsed.company === 'string' && parsed.company.trim()
    ? parsed.company.trim()
    : undefined;
  const period = typeof parsed.period === 'string' && parsed.period.trim()
    ? parsed.period.trim()
    : undefined;
  const reportType = typeof parsed.reportType === 'string' && parsed.reportType.trim()
    ? parsed.reportType.trim()
    : undefined;
  const summary = parsed.summary && typeof parsed.summary === 'object' && !Array.isArray(parsed.summary)
    ? (parsed.summary as Record<string, unknown>)
    : undefined;
  const warnings = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : undefined;

  return {
    reportId,
    reportType,
    title,
    company,
    period,
    downloadUrl,
    pdfDownloadUrl,
    summary,
    warnings,
  };
}

/** Builds a Teams Adaptive Card v1.4 attachment for a generated Excel/PDF report. */
export function buildReportAdaptiveCard(report: ParsedReportResult): ReplyAttachment {
  const facts: Array<{ title: string; value: string }> = [];
  if (report.company) facts.push({ title: 'Company', value: report.company });
  if (report.period) facts.push({ title: 'Period', value: report.period });

  if (report.summary) {
    for (const [k, v] of Object.entries(report.summary)) {
      if (facts.length >= 8) break;
      if (v === null || v === undefined || typeof v === 'object') continue;
      const label = k
        .replace(/([A-Z])/g, ' $1')
        .replace(/_/g, ' ')
        .replace(/^\w/, ch => ch.toUpperCase())
        .trim();
      facts.push({ title: label, value: formatMetricValue(v) });
    }
  }

  const body: Array<Record<string, unknown>> = [
    {
      type: 'TextBlock',
      text: report.title,
      weight: 'Bolder',
      size: 'Medium',
      wrap: true,
    },
  ];
  if (facts.length > 0) {
    body.push({
      type: 'FactSet',
      facts,
    });
  }
  if (report.warnings && report.warnings.length > 0) {
    body.push({
      type: 'TextBlock',
      text: `Note: ${report.warnings[0]}`,
      isSubtle: true,
      wrap: true,
      size: 'Small',
    });
  }

  const actions: Array<Record<string, unknown>> = [
    {
      type: 'Action.OpenUrl',
      title: 'Download Excel (.xlsx)',
      url: report.downloadUrl,
    },
  ];
  if (report.pdfDownloadUrl) {
    actions.push({
      type: 'Action.OpenUrl',
      title: 'Download PDF (.pdf)',
      url: report.pdfDownloadUrl,
    });
  }

  return {
    contentType: 'application/vnd.microsoft.card.adaptive',
    content: {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      type: 'AdaptiveCard',
      version: '1.4',
      body,
      actions,
    },
  };
}
