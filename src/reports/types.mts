export type ReportType =
  | 'cash_flow'
  | 'service_billing'
  | 'profit_and_loss'
  | 'investment'
  | 'm365_profitability_quarterly'
  | 'it_security_profitability_quarterly'
  | 'si_fms_profitability_quarterly'
  | 'expense_sheet_quarterly';

export interface ReportCatalogEntry {
  id: ReportType;
  title: string;
  defaultFileStem: string;
  description: string;
  aliases: string[];
  quarterly: boolean;
}

export const REPORT_CATALOG: readonly ReportCatalogEntry[] = [
  {
    id: 'cash_flow',
    title: 'Cash Flow Statement',
    defaultFileStem: 'Cash_Flow',
    description: 'Direct cash and bank inflows/outflows grouped into Operating, Investing, Financing, and Contra transfers with opening/closing Cash & Bank reconciliation.',
    aliases: ['cash flow', 'cashflow', 'cash & bank flow', 'fund flow'],
    quarterly: false,
  },
  {
    id: 'service_billing',
    title: 'Service Billing Report',
    defaultFileStem: 'Service_Billing',
    description: 'Outward sales and service billing analysis by month, customer, service ledger, and invoice register with GST breakup and open receivables.',
    aliases: ['service billing', 'billing', 'sales register', 'invoice register', 'revenue billing'],
    quarterly: false,
  },
  {
    id: 'profit_and_loss',
    title: 'Profit & Loss Statement',
    defaultFileStem: 'Profit_and_Loss_Statement',
    description: 'Vertical Profit & Loss statement with Revenue, COGS/Direct Costs, Gross Profit, Indirect Expenses, Net Profit, quarterly comparison, and ledger schedule.',
    aliases: ['profit & loss', 'profit and loss', 'p&l', 'pnl', 'income statement'],
    quarterly: true,
  },
  {
    id: 'investment',
    title: 'Investment Portfolio & Movement',
    defaultFileStem: 'Investment_Report',
    description: 'Summary of investment ledgers (FDs, mutual funds, shares, deposits), opening/additions/redemptions/closing balances, investment income, and transaction schedule.',
    aliases: ['investment', 'investments', 'fd report', 'portfolio'],
    quarterly: false,
  },
  {
    id: 'm365_profitability_quarterly',
    title: 'M365 Profitability (Quarterly)',
    defaultFileStem: 'M365_Profitability_Quarterly',
    description: 'Quarterly Q1-Q4 profitability statement for Microsoft 365 / M365 business line (Revenue, Direct Cost, Gross Margin %, Opex, Net Margin %, Unmapped Pool).',
    aliases: ['m365 profitability', 'm365', 'microsoft 365 profitability', 'o365 profitability'],
    quarterly: true,
  },
  {
    id: 'it_security_profitability_quarterly',
    title: 'IT Security Profitability (Quarterly)',
    defaultFileStem: 'IT_Security_Profitability_Quarterly',
    description: 'Quarterly Q1-Q4 profitability statement for IT Security business line (Revenue, Direct Cost, Gross Margin %, Opex, Net Margin %, Unmapped Pool).',
    aliases: ['it security profitability', 'it security', 'cybersecurity profitability', 'security profitability'],
    quarterly: true,
  },
  {
    id: 'si_fms_profitability_quarterly',
    title: 'SI & FMS Profitability (Quarterly)',
    defaultFileStem: 'SI_and_FMS_Profitability_Quarterly',
    description: 'Quarterly Q1-Q4 profitability statement for System Integration & Facility Management Services (SI & FMS) business line.',
    aliases: ['si & fms profitability', 'si & fms', 'si and fms', 'fms profitability', 'si profitability'],
    quarterly: true,
  },
  {
    id: 'expense_sheet_quarterly',
    title: 'Expense Sheet (Quarterly)',
    defaultFileStem: 'Expense_Sheet_Quarterly',
    description: 'Quarterly Q1-Q4 expense breakdown by Primary Group, Sub-Group, and Ledger with % of total expenses and QoQ variance.',
    aliases: ['expense sheet', 'expense sheet quarterly', 'quarterly expenses', 'opex sheet'],
    quarterly: true,
  },
] as const;

export const REPORT_TYPE_IDS = REPORT_CATALOG.map(r => r.id) as [ReportType, ...ReportType[]];

import type { SheetSpec } from '../xlsx-writer.mjs';

export type TallyPullFn = (
  reportName: string,
  params: Map<string, any>
) => Promise<{ data?: any; error?: string }>;

export interface GeneratedWorkbook {
  reportType: ReportType | 'table_export';
  title: string;
  company: string;
  fromDate: string;
  toDate: string;
  fileName: string;
  buffer: Buffer;
  sheets: string[];
  sheetSpecs?: SheetSpec[];
  summary: Record<string, unknown>;
  warnings: string[];
}
