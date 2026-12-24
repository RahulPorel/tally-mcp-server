// MCP tool & prompt registrations for intelligent Excel financial and management reporting.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { currentMcpContext, type CompanyAuthorizer, type McpProfile, type VerifiedPrincipal } from '../auth/context.mjs';
import { filterReportRowsByPolicy, resolvePrincipalPolicyFilters } from '../auth/policy.mjs';
import { checkTableAccess, executeSQLStructured, validateSQL } from '../database.mjs';
import { toolJson } from '../tool-json.mjs';
import { generateNamedExcelReport, listReportCatalog } from './calculators.mjs';
import { loadReportMappings } from './mapping.mjs';
import { parseReportDownloadAuthMode, ReportStore, type ReportDownloadAuthMode } from './store.mjs';
import { buildExcelFromStructuredTable } from './table-export.mjs';
import { REPORT_TYPE_IDS, type GeneratedWorkbook, type ReportType, type TallyPullFn } from './types.mjs';

export const EXCEL_REPORTING_INSTRUCTIONS = `Excel Reporting & Financial Statement Formatting Guidance:
- Use \`generate-excel-report\` immediately whenever the user asks for an Excel report, PDF report, spreadsheet, .xlsx, OR asks for any of these management reports (even without saying "Excel" or "PDF"): Cash flow, Service Billing, Profit & Loss statement, Investment, M365 Profitability_Quarterly, IT security Profitability_Quarterly, SI & FMS Profitability_Quarterly, Expense sheet_Quarterly.
- Use \`export-table-to-excel\` whenever an ad-hoc query (\`trial-balance\`, \`gstr1-summary\`, \`gstr2-summary\`, \`ledger-account\`, \`bills-outstanding\`, \`stock-summary\`, or \`query-database\`) would otherwise produce a wide or multi-row (>15 rows) table in chat, or when the user asks to export any Tally report to Excel or PDF.
- When presenting financial statements in chat (Profit & Loss, Trial Balance, Balance Sheet), always follow Tally / industry-standard grouped structure rather than flat alphabetical ledger dumps:
  * Profit & Loss: group by Trading Account (Sales / Direct Incomes minus Purchase / Direct Expenses = Gross Profit), then Other Income minus Indirect Expenses = Net Profit. Omit ₹0 Opening/Closing Stock lines unless non-zero, and present positive section figures clearly.
  * Trial Balance: summarize Opening Balance (Dr/Cr), Transactions (Debit / Credit), and Closing Balance (Dr/Cr) rather than printing negative numbers for both debits and credits.
- Keep brief single-fact lookups (a single ledger balance, loaded company list, invoice existence check) inline in chat.
- After generating a report, return a concise executive summary matching the structured sections from \`summary\`, highlight any \`warnings\`, and present the clickable \`downloadUrl\` (Excel .xlsx) and \`pdfDownloadUrl\` (PDF) when returned (or \`localFilePath\` in local mode). Never dump raw ungrouped ledger tables alongside a download link, and never invent figures.`;

export interface ExcelToolContext {
  pull: TallyPullFn;
  getActiveCompany: () => string | null;
  listLoadedCompanies: () => Promise<string[]>;
  getCompanyPeriod?: (company?: string) => Promise<{ fyFrom: string | null; fyTo: string | null } | null>;
  isEducationalMode?: () => Promise<boolean | null>;
  auditLog: (toolName: string, args: Record<string, any>, status: 'success' | 'error' | 'denied' | 'dryrun' | 'handoff', durationMs?: number) => void;
  errorResult: (code: any, opts?: { message?: string; retryable?: boolean; remedy?: string; logs?: string; extra?: Record<string, unknown> }) => any;
  stateRoot: string;
  reportStore?: ReportStore;
  mcpDomain?: string;
  downloadAuthMode?: ReportDownloadAuthMode;
  profile?: McpProfile;
  principal?: VerifiedPrincipal;
  policy?: CompanyAuthorizer;
}

function effectiveAuthContext(ctx: ExcelToolContext): {
  profile: McpProfile;
  principal?: VerifiedPrincipal;
  policy?: CompanyAuthorizer;
} {
  const live = currentMcpContext();
  return {
    profile: live?.profile ?? ctx.profile ?? 'full',
    principal: live?.principal ?? ctx.principal,
    policy: live?.policy ?? ctx.policy,
  };
}

function storeOrSaveWorkbook(
  wb: GeneratedWorkbook,
  ctx: ExcelToolContext
): {
  reportId?: string;
  fileName: string;
  pdfFileName?: string;
  downloadUrl?: string;
  pdfDownloadUrl?: string;
  localFilePath?: string;
  expiresAt?: string;
  downloadAuthMode?: ReportDownloadAuthMode;
} {
  if (ctx.reportStore && ctx.mcpDomain) {
    const authCtx = effectiveAuthContext(ctx);
    const stored = ctx.reportStore.put({
      fileName: wb.fileName,
      reportType: wb.reportType,
      title: wb.title,
      company: wb.company,
      ownerOid: authCtx.principal?.objectId,
      tenantId: authCtx.principal?.tenantId,
      buffer: wb.buffer,
      sheetSpecs: wb.sheetSpecs,
    });
    const base = ctx.mcpDomain.replace(/\/+$/, '');
    const mode = ctx.downloadAuthMode ?? parseReportDownloadAuthMode(process.env.REPORT_DOWNLOAD_AUTH);
    const signedToken = mode === 'signed-token'
      ? encodeURIComponent(ctx.reportStore.createSignedToken(stored.id, stored.expiresAt))
      : null;
    const downloadUrl = signedToken
      ? `${base}/reports/${stored.id}?token=${signedToken}`
      : `${base}/reports/${stored.id}`;
    const pdfDownloadUrl = signedToken
      ? `${base}/reports/${stored.id}?token=${signedToken}&format=pdf`
      : `${base}/reports/${stored.id}?format=pdf`;
    return {
      reportId: stored.id,
      fileName: stored.fileName,
      pdfFileName: stored.fileName.replace(/\.xlsx$/i, '.pdf'),
      downloadUrl,
      pdfDownloadUrl,
      expiresAt: new Date(stored.expiresAt).toISOString(),
      downloadAuthMode: mode,
    };
  }

  // Local stdio fallback: write inside <stateRoot>/exports.
  const outDir = path.join(ctx.stateRoot, 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const finalName = wb.fileName.replace(/\.xlsx$/i, `_${stamp}.xlsx`);
  const localFilePath = path.join(outDir, finalName);
  fs.writeFileSync(localFilePath, wb.buffer);
  return {
    fileName: finalName,
    localFilePath,
  };
}

async function resolveTargetCompany(explicit: string | undefined, ctx: ExcelToolContext): Promise<{ ok: true; company: string } | { ok: false; error: any }> {
  const authCtx = effectiveAuthContext(ctx);
  const trimmed = explicit?.trim();
  if (trimmed) {
    if (authCtx.policy && !authCtx.policy.isCompanyAllowed(authCtx.principal, trimmed)) {
      return {
        ok: false,
        error: ctx.errorResult('COMPANY_NOT_FOUND', {
          message: 'Access denied for the requested company.',
          retryable: false,
        }),
      };
    }
    return { ok: true, company: trimmed };
  }
  if (authCtx.profile === 'full' && !authCtx.policy) {
    const active = ctx.getActiveCompany()?.trim();
    if (active) return { ok: true, company: active };
  }
  const loaded = await ctx.listLoadedCompanies();
  if (loaded.length === 1) return { ok: true, company: loaded[0]! };
  if (loaded.length === 0) {
    return {
      ok: false,
      error: ctx.errorResult('PRECONDITION_FAILED', {
        message: 'No authorized company is currently loaded in Tally.',
        remedy: 'Load an approved company in Tally Prime (or verify access policy) and retry.',
        retryable: false,
      }),
    };
  }
  return {
    ok: false,
    error: ctx.errorResult('PRECONDITION_FAILED', {
      message: `Multiple companies are loaded (${loaded.join(', ')}) and no active company is selected.`,
      remedy: 'Pass targetCompany explicitly or call set-active-company first.',
      retryable: false,
    }),
  };
}

export function registerExcelReportTools(mcpServer: McpServer, ctx: ExcelToolContext): void {
  mcpServer.registerTool(
    'list-excel-report-templates',
    {
      title: 'List Excel Report Templates',
      description: 'Lists the 8 built-in management & financial Excel (.xlsx) report templates (Cash Flow, Service Billing, Profit & Loss, Investment, M365 / IT Security / SI & FMS Quarterly Profitability, Expense Sheet Quarterly) plus ad-hoc table export, along with the current segment mapping source.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const start = Date.now();
      const authCtx = effectiveAuthContext(ctx);
      const mappingInfo = loadReportMappings();
      const visibleReports = listReportCatalog().filter(r =>
        !authCtx.policy?.isReportTypeAllowed || authCtx.policy.isReportTypeAllowed(authCtx.principal, r.id),
      );
      ctx.auditLog('list-excel-report-templates', {}, 'success', Date.now() - start);
      return {
        content: [{
          type: 'text',
          text: toolJson({
            reports: visibleReports.map(r => ({
              reportType: r.id,
              title: r.title,
              quarterly: r.quarterly,
              description: r.description,
              aliases: r.aliases,
            })),
            adHocExportTool: 'export-table-to-excel',
            fyStartMonth: mappingInfo.mappings.fyStartMonth,
            mappingSource: mappingInfo.source,
            ...(mappingInfo.warning ? { mappingWarning: mappingInfo.warning } : {}),
            guidance: EXCEL_REPORTING_INSTRUCTIONS,
          }, null, 2),
        }],
      };
    }
  );

  mcpServer.registerTool(
    'generate-excel-report',
    {
      title: 'Generate Excel Report',
      description: `Generates a formatted, multi-sheet, formula-driven Excel (.xlsx) workbook from read-only Tally Prime data and returns a concise executive summary plus a secure download URL (or local file path). Use this whenever the user asks for an Excel/spreadsheet report OR asks for Cash flow, Service Billing, Profit & Loss statement, Investment, M365 Profitability_Quarterly, IT security Profitability_Quarterly, SI & FMS Profitability_Quarterly, or Expense sheet_Quarterly.`,
      inputSchema: {
        reportType: z.enum(REPORT_TYPE_IDS).describe('Report template ID: cash_flow | service_billing | profit_and_loss | investment | m365_profitability_quarterly | it_security_profitability_quarterly | si_fms_profitability_quarterly | expense_sheet_quarterly'),
        targetCompany: z.string().max(256).optional().describe('Exact Tally company name. Omit only if one company is loaded or active via set-active-company.'),
        financialYear: z.string().max(32).optional().describe('Financial year such as "2025-26" or "FY2025-26". Ignored if fromDate and toDate are provided.'),
        fromDate: z.string().optional().describe('Start date in YYYY-MM-DD format (provide with toDate).'),
        toDate: z.string().optional().describe('End date in YYYY-MM-DD format (provide with fromDate).'),
        includeVoucherDrilldown: z.boolean().optional().describe('Include detailed voucher/invoice register tab where applicable (default true).'),
        titleOverride: z.string().max(120).optional().describe('Optional custom banner title inside the workbook.'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const start = Date.now();
      try {
        const authCtx = effectiveAuthContext(ctx);
        if (authCtx.policy?.isReportTypeAllowed && !authCtx.policy.isReportTypeAllowed(authCtx.principal, args.reportType)) {
          ctx.auditLog('generate-excel-report', { reportType: args.reportType }, 'denied', Date.now() - start);
          return ctx.errorResult('PRECONDITION_FAILED', {
            message: `Access denied: report template "${args.reportType}" is not permitted for your role.`,
            retryable: false,
          });
        }

        const comp = await resolveTargetCompany(args.targetCompany, ctx);
        if (!comp.ok) {
          ctx.auditLog('generate-excel-report', { reportType: args.reportType }, 'denied', Date.now() - start);
          return comp.error;
        }

        const rawExclGroups = authCtx.policy?.excludedLedgerGroups?.(authCtx.principal) ?? [];
        const rawExclLedgers = authCtx.policy?.excludedLedgerNames?.(authCtx.principal) ?? [];
        const reportFilters = (rawExclGroups.length > 0 || rawExclLedgers.length > 0)
          ? await resolvePrincipalPolicyFilters(ctx.pull, authCtx.policy, authCtx.principal, comp.company)
          : null;

        const checkedPull: TallyPullFn = reportFilters
          ? async (reportName, params) => {
              const res = await ctx.pull(reportName, params);
              if (res.error || !Array.isArray(res.data) || reportName === 'chart-of-accounts') return res;
              const { redactedCount } = filterReportRowsByPolicy({
                reportName,
                rows: res.data,
                excludedGroups: reportFilters.excludedGroups,
                excludedLedgers: reportFilters.excludedLedgers,
              });
              if (redactedCount > 0) {
                throw new Error(`Access denied: report "${args.reportType}" includes ledger or group data restricted by your role policy.`);
              }
              return res;
            }
          : ctx.pull;

        let fallbackFromDate: string | null = null;
        let fallbackToDate: string | null = null;
        if (!args.financialYear && !args.fromDate && !args.toDate && ctx.getCompanyPeriod) {
          try {
            const p = await ctx.getCompanyPeriod(comp.company);
            if (p) {
              fallbackFromDate = p.fyFrom;
              fallbackToDate = p.fyTo;
            }
          } catch {
            // Fall back cleanly to defaultFinancialYearBounds inside calculator.
          }
        }

        const eduMode = ctx.isEducationalMode ? (await ctx.isEducationalMode() === true) : false;

        const wb = await generateNamedExcelReport(checkedPull, {
          reportType: args.reportType as ReportType,
          company: comp.company,
          financialYear: args.financialYear,
          fromDate: args.fromDate,
          toDate: args.toDate,
          includeVoucherDrilldown: args.includeVoucherDrilldown,
          titleOverride: args.titleOverride,
          fallbackFromDate,
          fallbackToDate,
          educationalMode: eduMode,
        });

        if (eduMode && !wb.warnings.some(w => w.includes('Educational mode'))) {
          wb.warnings.push('Tally is running in Educational mode (dates restricted to 1st, 2nd, 31st); period-end dates outside those days may be constrained by Tally.');
        }

        const delivery = storeOrSaveWorkbook(wb, ctx);
        ctx.auditLog('generate-excel-report', { reportType: args.reportType, company: comp.company, fromDate: wb.fromDate, toDate: wb.toDate }, 'success', Date.now() - start);

        return {
          content: [{
            type: 'text',
            text: toolJson({
              ok: true,
              reportType: wb.reportType,
              title: wb.title,
              company: wb.company,
              period: { fromDate: wb.fromDate, toDate: wb.toDate },
              sheets: wb.sheets,
              summary: wb.summary,
              warnings: wb.warnings,
              ...delivery,
              note: delivery.downloadUrl
                ? (delivery.downloadAuthMode === 'session-or-password'
                    ? 'Share downloadUrl with the user. Clicking it in a browser will prompt for the server password if not already signed in.'
                    : delivery.downloadAuthMode === 'entra-bearer'
                      ? 'Share downloadUrl (.xlsx) and pdfDownloadUrl (.pdf) with the signed-in user; opening in a browser authenticates via Microsoft Entra for the report owner.'
                      : 'Share downloadUrl (.xlsx) and pdfDownloadUrl (.pdf) with the user; they expire automatically.')
                : 'Workbook saved locally.',
            }, null, 2),
          }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.auditLog('generate-excel-report', { reportType: args.reportType }, 'error', Date.now() - start);
        return ctx.errorResult('PRECONDITION_FAILED', {
          message: msg,
          retryable: false,
        });
      }
    }
  );

  mcpServer.registerTool(
    'export-table-to-excel',
    {
      title: 'Export Cached Report Table to Excel',
      description: `Exports any cached DuckDB report table (from trial-balance, gstr1-summary, gstr2-summary, ledger-account, bills-outstanding, stock-summary, chart-of-accounts, etc.) or a validated SELECT query on that table into a formatted Excel (.xlsx) workbook with auto-totals and a download URL. Use this instead of printing wide/long tables in chat.`,
      inputSchema: {
        tableID: z.string().regex(/^t_[a-f0-9]+$/i).optional().describe('Cached DuckDB tableID returned by a Tally report tool (e.g. "t_abcd1234...").'),
        sql: z.string().max(4000).optional().describe('Optional read-only SQL SELECT query over the cached table (if omitted, exports SELECT * FROM <tableID>).'),
        title: z.string().max(120).optional().describe('Workbook title banner (e.g. "Trial Balance FY 2025-26").'),
        targetCompany: z.string().max(256).optional().describe('Company name shown in the workbook header.'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const start = Date.now();
      try {
        const authCtx = effectiveAuthContext(ctx);
        if (!args.tableID && !args.sql) {
          ctx.auditLog('export-table-to-excel', {}, 'denied', Date.now() - start);
          return ctx.errorResult('PRECONDITION_FAILED', {
            message: 'Provide tableID or a SELECT sql query.',
            retryable: false,
          });
        }

        if ((authCtx.profile === 'review-readonly' || authCtx.policy) && args.sql) {
          ctx.auditLog('export-table-to-excel', { tableID: args.tableID }, 'denied', Date.now() - start);
          return ctx.errorResult('PRECONDITION_FAILED', {
            message: 'Custom SQL queries are disabled in review-readonly/policy mode; provide tableID directly.',
            retryable: false,
          });
        }

        if (args.tableID && (authCtx.principal || authCtx.policy || authCtx.profile === 'review-readonly')) {
          const tableDenied = checkTableAccess(args.tableID, {
            ownerOid: authCtx.principal?.objectId,
            tenantId: authCtx.principal?.tenantId,
            policy: authCtx.policy,
            principal: authCtx.principal,
            requireOwner: Boolean(authCtx.principal),
          });
          if (tableDenied) {
            ctx.auditLog('export-table-to-excel', { tableID: args.tableID }, 'denied', Date.now() - start);
            return ctx.errorResult('PRECONDITION_FAILED', {
              message: tableDenied,
              retryable: false,
            });
          }
        }

        if (args.targetCompany?.trim() && authCtx.policy && !authCtx.policy.isCompanyAllowed(authCtx.principal, args.targetCompany.trim())) {
          ctx.auditLog('export-table-to-excel', { targetCompany: args.targetCompany }, 'denied', Date.now() - start);
          return ctx.errorResult('COMPANY_NOT_FOUND', {
            message: 'Access denied for the requested company.',
            retryable: false,
          });
        }

        const query = args.sql?.trim() || `SELECT * FROM ${args.tableID}`;
        const sqlError = validateSQL(query);
        if (sqlError) {
          ctx.auditLog('export-table-to-excel', {}, 'denied', Date.now() - start);
          return ctx.errorResult('PRECONDITION_FAILED', {
            message: `SQL rejected: ${sqlError}`,
            retryable: false,
          });
        }

        const structured = await executeSQLStructured(query);
        const company = args.targetCompany?.trim()
          || (authCtx.profile === 'full' && !authCtx.policy ? ctx.getActiveCompany() : undefined)
          || 'Tally Company';
        const title = args.title?.trim() || (args.tableID ? `Tally Export (${args.tableID})` : 'Tally Report Export');
        const wb = buildExcelFromStructuredTable({
          title,
          company,
          sourceRef: args.tableID || 'DuckDB SELECT query',
          table: structured,
          humanizeHeaders: true,
        });

        const delivery = storeOrSaveWorkbook(wb, ctx);
        ctx.auditLog('export-table-to-excel', { tableID: args.tableID, rowCount: structured.rows.length }, 'success', Date.now() - start);

        return {
          content: [{
            type: 'text',
            text: toolJson({
              ok: true,
              title: wb.title,
              company: wb.company,
              sheets: wb.sheets,
              summary: wb.summary,
              warnings: wb.warnings,
              ...delivery,
            }, null, 2),
          }],
        };
      } catch (err) {
        ctx.auditLog('export-table-to-excel', { tableID: args.tableID }, 'error', Date.now() - start);
        return ctx.errorResult('UNKNOWN', {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );
}
