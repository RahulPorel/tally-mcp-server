// Exports any DuckDB query / cached report tableID into a formatted Excel (.xlsx) workbook.

import { buildWorkbookXlsx, cellRef, type CellInput, type SheetMerge, type SheetSpec } from '../xlsx-writer.mjs';
import type { GeneratedWorkbook } from './types.mjs';

export interface StructuredTableColumn {
  name: string;
  type: 'string' | 'number' | 'date' | 'boolean';
}

export interface StructuredTableResult {
  columns: StructuredTableColumn[];
  rows: Array<Array<string | number | Date | boolean | null>>;
  truncated?: boolean;
}

const KNOWN_HEADER_LABELS: Record<string, string> = {
  ledger_name: 'Particulars',
  group_name: 'Under Group',
  parent_group: 'Primary Group',
  opening_balance: 'Opening Balance',
  net_debit: 'Debit',
  net_credit: 'Credit',
  closing_balance: 'Closing Balance',
  voucher_number: 'Voucher No.',
  voucher_type: 'Voucher Type',
  party_name: 'Party Name',
  party_ledger: 'Party / Counter Ledger',
  taxable_value: 'Taxable Value',
  cgst_amount: 'CGST',
  sgst_amount: 'SGST',
  igst_amount: 'IGST',
  cess_amount: 'Cess',
  invoice_value: 'Invoice Value',
  bill_date: 'Bill Date',
  reference_number: 'Ref. No.',
  outstanding_amount: 'Outstanding Amount',
  overdue_days: 'Overdue (Days)',
  stock_item: 'Stock Item',
  master_id: 'Master ID',
};

function formatColumnHeader(name: string, humanize: boolean): string {
  if (!humanize) return name;
  const key = name.trim().toLowerCase();
  if (KNOWN_HEADER_LABELS[key]) return KNOWN_HEADER_LABELS[key]!;
  return name
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

const TRIAL_BALANCE_COLS = ['ledger_name', 'group_name', 'opening_balance', 'net_debit', 'net_credit', 'closing_balance'] as const;
const BILLS_AGEING_COLS = ['bill_date', 'reference_number', 'outstanding_amount', 'party_name', 'overdue_days'] as const;

function matchColumnMap<T extends readonly string[]>(cols: StructuredTableColumn[], required: T): Record<T[number], number> | null {
  const index = new Map<string, number>();
  cols.forEach((c, i) => index.set(c.name.trim().toLowerCase(), i));
  if (cols.length !== required.length) return null;
  const out = {} as Record<T[number], number>;
  for (const req of required) {
    const pos = index.get(req);
    if (pos === undefined) return null;
    (out as Record<string, number>)[req] = pos;
  }
  return out;
}

function splitSignedDebitCredit(raw: unknown): { dr: number; cr: number } {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw ?? 0);
  if (!Number.isFinite(n) || n === 0) return { dr: 0, cr: 0 };
  const val = Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
  // Tally pull convention: negative = Debit balance, positive = Credit balance.
  return n < 0 ? { dr: val, cr: 0 } : { dr: 0, cr: val };
}

function unsignedAmount(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw ?? 0);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
}

function buildTrialBalanceWorkbook(opts: {
  title: string;
  company: string;
  sourceRef: string;
  table: StructuredTableResult;
  colMap: Record<(typeof TRIAL_BALANCE_COLS)[number], number>;
  now: Date;
  warnings: string[];
}): GeneratedWorkbook {
  const tbHeaders = [
    'Particulars',
    'Under Group',
    'Opening Debit',
    'Opening Credit',
    'Transactions Debit',
    'Transactions Credit',
    'Closing Debit',
    'Closing Credit',
  ];
  const colCount = tbHeaders.length;
  const rows: CellInput[][] = [
    [{ type: 'string', value: opts.title, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${opts.company}  |  Source: ${opts.sourceRef}  |  Generated: ${opts.now.toISOString().slice(0, 19).replace('T', ' ')} UTC`,
      style: 'subtitle',
    }],
    [],
    tbHeaders.map(h => ({ type: 'string' as const, value: h, style: 'header' as const })),
  ];
  const merges: SheetMerge[] = [
    { startRow: 1, startCol: 1, endRow: 1, endCol: colCount },
    { startRow: 2, startCol: 1, endRow: 2, endCol: colCount },
  ];

  const dataStart = rows.length + 1;
  const totals = [0, 0, 0, 0, 0, 0];
  const byGroup = new Map<string, { count: number; sums: [number, number, number, number, number, number] }>();

  let adjustedPlRow = false;
  opts.table.rows.forEach((rawRow, rIdx) => {
    const z = rIdx % 2 === 1;
    const ledger = String(rawRow[opts.colMap.ledger_name] ?? '').trim();
    const rawGroup = String(rawRow[opts.colMap.group_name] ?? '').trim();
    const group = rawGroup || 'Primary';
    const open = splitSignedDebitCredit(rawRow[opts.colMap.opening_balance]);
    const dr = unsignedAmount(rawRow[opts.colMap.net_debit]);
    const cr = unsignedAmount(rawRow[opts.colMap.net_credit]);
    // Tally's built-in "Profit & Loss A/c" ledger exposes Opening + Current Period Profit as its
    // ClosingBalance, while individual Income & Expense ledgers already appear in this Trial Balance.
    // Keep only its Opening Balance (prior-year retained P&L) so current-period profit isn't double-counted.
    const isSystemPl = ledger.toLowerCase() === 'profit & loss a/c' && rawGroup === '' && dr === 0 && cr === 0;
    const rawClose = splitSignedDebitCredit(rawRow[opts.colMap.closing_balance]);
    const close = isSystemPl && (rawClose.dr !== open.dr || rawClose.cr !== open.cr)
      ? (adjustedPlRow = true, open)
      : rawClose;
    const vals: [number, number, number, number, number, number] = [open.dr, open.cr, dr, cr, close.dr, close.cr];

    vals.forEach((v, i) => {
      totals[i] = Math.round(((totals[i] ?? 0) + v + Number.EPSILON) * 100) / 100;
    });

    const grp = byGroup.get(group) ?? { count: 0, sums: [0, 0, 0, 0, 0, 0] };
    grp.count++;
    vals.forEach((v, i) => {
      grp.sums[i] = Math.round(((grp.sums[i] ?? 0) + v + Number.EPSILON) * 100) / 100;
    });
    byGroup.set(group, grp);

    rows.push([
      { type: 'string', value: ledger, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: group, style: z ? 'textZebra' : 'text' },
      ...vals.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
    ]);
  });

  if (opts.table.rows.length > 0) {
    const dataEnd = rows.length;
    rows.push([
      { type: 'string', value: 'Grand Total', style: 'labelTotal' },
      { type: 'string', value: `${opts.table.rows.length} ledger(s)`, style: 'labelTotal' },
      ...totals.map((tot, idx) => {
        const colLetter = cellRef(1, idx + 3).replace(/\d+$/, '');
        return {
          type: 'formula' as const,
          formula: `SUM(${colLetter}${dataStart}:${colLetter}${dataEnd})`,
          value: tot,
          style: 'currencyTotal' as const,
        };
      }),
    ]);
  }

  // Group Summary sheet (mirrors Tally's Group-wise Trial Balance view)
  const grpRows: CellInput[][] = [
    [{ type: 'string', value: `${opts.title} - Group Summary`, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${opts.company}  |  Rollup by Tally Group`,
      style: 'subtitle',
    }],
    [],
    ['Under Group', 'Ledgers', 'Opening Debit', 'Opening Credit', 'Transactions Debit', 'Transactions Credit', 'Closing Debit', 'Closing Credit']
      .map(h => ({ type: 'string' as const, value: h, style: 'header' as const })),
  ];
  const sortedGroups = [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const grpStart = grpRows.length + 1;
  sortedGroups.forEach(([groupName, info], idx) => {
    const z = idx % 2 === 1;
    grpRows.push([
      { type: 'string', value: groupName, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: info.count, style: 'integer' },
      ...info.sums.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
    ]);
  });
  if (sortedGroups.length > 0) {
    const grpEnd = grpRows.length;
    grpRows.push([
      { type: 'string', value: 'Grand Total', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(B${grpStart}:B${grpEnd})`, value: opts.table.rows.length, style: 'integerTotal' },
      ...totals.map((tot, idx) => {
        const colLetter = cellRef(1, idx + 3).replace(/\d+$/, '');
        return {
          type: 'formula' as const,
          formula: `SUM(${colLetter}${grpStart}:${colLetter}${grpEnd})`,
          value: tot,
          style: 'currencyTotal' as const,
        };
      }),
    ]);
  }

  if (adjustedPlRow) {
    opts.warnings.push('System ledger "Profit & Loss A/c" shows prior-year opening balance only so current-period profit is not double-counted alongside Income & Expense ledgers.');
  }

  const metaRows: CellInput[][] = [
    [{ type: 'string', value: 'Export Metadata', style: 'title' }, ''],
    [],
    [{ type: 'string', value: 'Title', style: 'textBold' }, { type: 'string', value: opts.title, style: 'text' }],
    [{ type: 'string', value: 'Company', style: 'textBold' }, { type: 'string', value: opts.company, style: 'text' }],
    [{ type: 'string', value: 'Source Reference', style: 'textBold' }, { type: 'string', value: opts.sourceRef, style: 'text' }],
    [{ type: 'string', value: 'Rows Exported', style: 'textBold' }, { type: 'number', value: opts.table.rows.length, style: 'integer' }],
    [{ type: 'string', value: 'Opening Debit Total', style: 'textBold' }, { type: 'number', value: totals[0]!, style: 'currency' }],
    [{ type: 'string', value: 'Opening Credit Total', style: 'textBold' }, { type: 'number', value: totals[1]!, style: 'currency' }],
    [{ type: 'string', value: 'Transactions Debit Total', style: 'textBold' }, { type: 'number', value: totals[2]!, style: 'currency' }],
    [{ type: 'string', value: 'Transactions Credit Total', style: 'textBold' }, { type: 'number', value: totals[3]!, style: 'currency' }],
    [{ type: 'string', value: 'Closing Debit Total', style: 'textBold' }, { type: 'number', value: totals[4]!, style: 'currency' }],
    [{ type: 'string', value: 'Closing Credit Total', style: 'textBold' }, { type: 'number', value: totals[5]!, style: 'currency' }],
    [{ type: 'string', value: 'Generated (UTC)', style: 'textBold' }, { type: 'string', value: opts.now.toISOString(), style: 'text' }],
  ];

  const sheets: SheetSpec[] = [
    {
      name: 'Report Data',
      rows,
      merges,
      freezeRow: 4,
      autoFilter: opts.table.rows.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + opts.table.rows.length, endCol: colCount } : undefined,
      colWidths: [34, 24, 16, 16, 18, 18, 16, 16],
    },
    {
      name: 'Group Summary',
      rows: grpRows,
      merges: [
        { startRow: 1, startCol: 1, endRow: 1, endCol: 8 },
        { startRow: 2, startCol: 1, endRow: 2, endCol: 8 },
      ],
      freezeRow: 4,
      autoFilter: sortedGroups.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + sortedGroups.length, endCol: 8 } : undefined,
      colWidths: [30, 10, 16, 16, 18, 18, 16, 16],
    },
    {
      name: 'Metadata',
      rows: metaRows,
      merges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
      colWidths: [28, 46],
    },
  ];

  const safeTitle = opts.title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'Trial_Balance';
  return {
    reportType: 'table_export',
    title: opts.title,
    company: opts.company,
    fromDate: opts.now.toISOString().slice(0, 10),
    toDate: opts.now.toISOString().slice(0, 10),
    fileName: `${safeTitle}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      rowCount: opts.table.rows.length,
      columnCount: colCount,
      columns: tbHeaders,
      openingDebitTotal: totals[0],
      openingCreditTotal: totals[1],
      transactionsDebitTotal: totals[2],
      transactionsCreditTotal: totals[3],
      closingDebitTotal: totals[4],
      closingCreditTotal: totals[5],
    },
    warnings: opts.warnings,
  };
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

type AgeingBucketKey = 'b0_30' | 'b31_60' | 'b61_90' | 'b90_plus';

function classifyAgeingBucket(overdueDays: number): { key: AgeingBucketKey; label: string } {
  if (overdueDays <= 30) return { key: 'b0_30', label: '0-30 Days' };
  if (overdueDays <= 60) return { key: 'b31_60', label: '31-60 Days' };
  if (overdueDays <= 90) return { key: 'b61_90', label: '61-90 Days' };
  return { key: 'b90_plus', label: 'Above 90 Days' };
}

function buildBillsAgeingWorkbook(opts: {
  title: string;
  company: string;
  sourceRef: string;
  table: StructuredTableResult;
  colMap: Record<(typeof BILLS_AGEING_COLS)[number], number>;
  now: Date;
  warnings: string[];
}): GeneratedWorkbook {
  const parsed = opts.table.rows.map((rawRow) => {
    const rawAmt = Number(rawRow[opts.colMap.outstanding_amount] ?? 0);
    const rawDays = Number(rawRow[opts.colMap.overdue_days] ?? 0);
    return {
      billDate: rawRow[opts.colMap.bill_date],
      refNo: String(rawRow[opts.colMap.reference_number] ?? '').trim(),
      rawAmount: Number.isFinite(rawAmt) ? rawAmt : 0,
      partyName: String(rawRow[opts.colMap.party_name] ?? '').trim() || 'Unspecified Party',
      overdueDays: Number.isFinite(rawDays) ? Math.max(0, Math.round(rawDays)) : 0,
    };
  });

  // Tally Debtors receivables carry negative ClosingBalance; flip sign when net is negative so receivables display positively.
  const rawNet = parsed.reduce((s, r) => s + r.rawAmount, 0);
  const signFactor = rawNet < 0 ? -1 : 1;

  interface PartyBucketAcc {
    partyName: string;
    billCount: number;
    b0_30: number;
    b31_60: number;
    b61_90: number;
    b90_plus: number;
    total: number;
  }

  const byParty = new Map<string, PartyBucketAcc>();
  const bucketTotals: Record<AgeingBucketKey, number> = { b0_30: 0, b31_60: 0, b61_90: 0, b90_plus: 0 };
  let grandTotal = 0;

  const billRowsNormalized = parsed.map((r) => {
    const amount = round2(r.rawAmount * signFactor);
    const bucket = classifyAgeingBucket(r.overdueDays);
    bucketTotals[bucket.key] = round2(bucketTotals[bucket.key] + amount);
    grandTotal = round2(grandTotal + amount);

    const acc = byParty.get(r.partyName) ?? {
      partyName: r.partyName,
      billCount: 0,
      b0_30: 0,
      b31_60: 0,
      b61_90: 0,
      b90_plus: 0,
      total: 0,
    };
    acc.billCount++;
    acc[bucket.key] = round2(acc[bucket.key] + amount);
    acc.total = round2(acc.total + amount);
    byParty.set(r.partyName, acc);

    return {
      ...r,
      amount,
      bucketLabel: bucket.label,
    };
  });

  const sortedParties = Array.from(byParty.values()).sort((a, b) => b.total - a.total || a.partyName.localeCompare(b.partyName));
  const partyHeaders = ['Party Name', 'Bills', '0-30 Days', '31-60 Days', '61-90 Days', 'Above 90 Days', 'Total Outstanding', '% Share'];
  const partyRows: CellInput[][] = [
    [{ type: 'string', value: `${opts.title} - Party-wise Summary`, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${opts.company}  |  Source: ${opts.sourceRef}  |  Generated: ${opts.now.toISOString().slice(0, 19).replace('T', ' ')} UTC`,
      style: 'subtitle',
    }],
    [],
    partyHeaders.map(h => ({ type: 'string' as const, value: h, style: 'header' as const })),
  ];

  const pStart = partyRows.length + 1;
  const pEnd = pStart + sortedParties.length - 1;
  const pTotalRow = pEnd + 1;

  sortedParties.forEach((p, idx) => {
    const z = idx % 2 === 1;
    const rNum = pStart + idx;
    const pct = grandTotal !== 0 ? p.total / grandTotal : 0;
    partyRows.push([
      { type: 'string', value: p.partyName, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: p.billCount, style: 'integer' },
      { type: 'number', value: p.b0_30, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: p.b31_60, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: p.b61_90, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: p.b90_plus, style: z ? 'currencyZebra' : 'currency' },
      { type: 'formula', formula: `SUM(C${rNum}:F${rNum})`, value: p.total, style: 'currencyBold' },
      { type: 'formula', formula: `IFERROR(G${rNum}/$G$${pTotalRow},0)`, value: pct, style: 'percent' },
    ]);
  });

  if (sortedParties.length > 0) {
    partyRows.push([
      { type: 'string', value: 'Grand Total', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(B${pStart}:B${pEnd})`, value: billRowsNormalized.length, style: 'integerTotal' },
      { type: 'formula', formula: `SUM(C${pStart}:C${pEnd})`, value: bucketTotals.b0_30, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${pStart}:D${pEnd})`, value: bucketTotals.b31_60, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${pStart}:E${pEnd})`, value: bucketTotals.b61_90, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(F${pStart}:F${pEnd})`, value: bucketTotals.b90_plus, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(G${pStart}:G${pEnd})`, value: grandTotal, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(H${pStart}:H${pEnd})`, value: grandTotal !== 0 ? 1 : 0, style: 'percentTotal' },
    ]);
  }

  // Sheet 2: Bill-wise (Invoice-wise) Ageing sorted by Party then Overdue descending.
  const sortedBills = [...billRowsNormalized].sort((a, b) =>
    a.partyName.localeCompare(b.partyName) || b.overdueDays - a.overdueDays || a.refNo.localeCompare(b.refNo),
  );
  const billHeaders = ['Party Name', 'Bill Date', 'Ref. No.', 'Overdue (Days)', 'Ageing Bucket', 'Outstanding Amount'];
  const billRows: CellInput[][] = [
    [{ type: 'string', value: `${opts.title} - Bill-wise Detail`, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${opts.company}  |  ${sortedBills.length} bill(s) across ${sortedParties.length} party(ies)`,
      style: 'subtitle',
    }],
    [],
    billHeaders.map(h => ({ type: 'string' as const, value: h, style: 'header' as const })),
  ];

  const bStart = billRows.length + 1;
  sortedBills.forEach((b, idx) => {
    const z = idx % 2 === 1;
    const dateCell: CellInput = b.billDate instanceof Date || (typeof b.billDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(b.billDate))
      ? { type: 'date', value: b.billDate as Date | string, style: 'date' }
      : { type: 'string', value: String(b.billDate ?? ''), style: z ? 'textZebra' : 'text' };
    billRows.push([
      { type: 'string', value: b.partyName, style: z ? 'textZebra' : 'text' },
      dateCell,
      { type: 'string', value: b.refNo, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: b.overdueDays, style: 'integer' },
      { type: 'string', value: b.bucketLabel, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: b.amount, style: b.amount < 0 ? 'currencyNegRed' : (z ? 'currencyZebra' : 'currency') },
    ]);
  });

  if (sortedBills.length > 0) {
    const bEnd = billRows.length;
    billRows.push([
      { type: 'string', value: 'Grand Total', style: 'labelTotal' },
      { type: 'string', value: '', style: 'labelTotal' },
      { type: 'string', value: `${sortedBills.length} bill(s)`, style: 'labelTotal' },
      { type: 'string', value: '', style: 'labelTotal' },
      { type: 'string', value: '', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(F${bStart}:F${bEnd})`, value: grandTotal, style: 'currencyTotal' },
    ]);
  }

  const metaRows: CellInput[][] = [
    [{ type: 'string', value: 'Export Metadata', style: 'title' }, ''],
    [],
    [{ type: 'string', value: 'Title', style: 'textBold' }, { type: 'string', value: opts.title, style: 'text' }],
    [{ type: 'string', value: 'Company', style: 'textBold' }, { type: 'string', value: opts.company, style: 'text' }],
    [{ type: 'string', value: 'Source Reference', style: 'textBold' }, { type: 'string', value: opts.sourceRef, style: 'text' }],
    [{ type: 'string', value: 'Parties', style: 'textBold' }, { type: 'number', value: sortedParties.length, style: 'integer' }],
    [{ type: 'string', value: 'Bills Exported', style: 'textBold' }, { type: 'number', value: sortedBills.length, style: 'integer' }],
    [{ type: 'string', value: 'Total Outstanding', style: 'textBold' }, { type: 'number', value: grandTotal, style: 'currencyBold' }],
    [{ type: 'string', value: 'Generated (UTC)', style: 'textBold' }, { type: 'string', value: opts.now.toISOString(), style: 'text' }],
  ];

  const sheets: SheetSpec[] = [
    {
      name: 'Party-wise Ageing',
      rows: partyRows,
      merges: [
        { startRow: 1, startCol: 1, endRow: 1, endCol: 8 },
        { startRow: 2, startCol: 1, endRow: 2, endCol: 8 },
      ],
      freezeRow: 4,
      autoFilter: sortedParties.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + sortedParties.length, endCol: 8 } : undefined,
      colWidths: [34, 8, 15, 15, 15, 16, 18, 11],
      landscape: true,
    },
    {
      name: 'Bill-wise Ageing',
      rows: billRows,
      merges: [
        { startRow: 1, startCol: 1, endRow: 1, endCol: 6 },
        { startRow: 2, startCol: 1, endRow: 2, endCol: 6 },
      ],
      freezeRow: 4,
      autoFilter: sortedBills.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + sortedBills.length, endCol: 6 } : undefined,
      colWidths: [34, 13, 18, 14, 16, 18],
      landscape: true,
    },
    {
      name: 'Metadata',
      rows: metaRows,
      merges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
      colWidths: [24, 46],
    },
  ];

  const safeTitle = opts.title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'Bills_Outstanding_Ageing';
  return {
    reportType: 'table_export',
    title: opts.title,
    company: opts.company,
    fromDate: opts.now.toISOString().slice(0, 10),
    toDate: opts.now.toISOString().slice(0, 10),
    fileName: `${safeTitle}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      billCount: sortedBills.length,
      partyCount: sortedParties.length,
      totalOutstanding: grandTotal,
      ageingBuckets: {
        '0-30 Days': bucketTotals.b0_30,
        '31-60 Days': bucketTotals.b31_60,
        '61-90 Days': bucketTotals.b61_90,
        'Above 90 Days': bucketTotals.b90_plus,
      },
    },
    warnings: opts.warnings,
  };
}

export function buildExcelFromStructuredTable(opts: {
  title: string;
  company: string;
  sourceRef: string;
  table: StructuredTableResult;
  humanizeHeaders?: boolean;
  now?: Date;
}): GeneratedWorkbook {
  const now = opts.now ?? new Date();
  const cols = opts.table.columns;
  const warnings: string[] = [];
  if (opts.table.truncated) {
    warnings.push(`Export truncated at ${opts.table.rows.length} rows.`);
  }

  const tbMap = matchColumnMap(cols, TRIAL_BALANCE_COLS);
  if (tbMap) {
    return buildTrialBalanceWorkbook({
      title: opts.title,
      company: opts.company,
      sourceRef: opts.sourceRef,
      table: opts.table,
      colMap: tbMap,
      now,
      warnings,
    });
  }

  const billsMap = matchColumnMap(cols, BILLS_AGEING_COLS);
  if (billsMap) {
    return buildBillsAgeingWorkbook({
      title: opts.title,
      company: opts.company,
      sourceRef: opts.sourceRef,
      table: opts.table,
      colMap: billsMap,
      now,
      warnings,
    });
  }

  const colCount = Math.max(1, cols.length);
  const humanize = opts.humanizeHeaders === true;

  const rows: CellInput[][] = [
    [{ type: 'string', value: opts.title, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${opts.company}  |  Source: ${opts.sourceRef}  |  Generated: ${now.toISOString().slice(0, 19).replace('T', ' ')} UTC`,
      style: 'subtitle',
    }],
    [],
  ];
  const merges: SheetMerge[] = colCount > 1
    ? [
        { startRow: 1, startCol: 1, endRow: 1, endCol: colCount },
        { startRow: 2, startCol: 1, endRow: 2, endCol: colCount },
      ]
    : [];

  rows.push(cols.map(c => ({ type: 'string' as const, value: formatColumnHeader(c.name, humanize), style: 'header' as const })));
  const dataStart = rows.length + 1;
  const numericTotals = cols.map(() => 0);
  const hasNumericData = cols.map(c => c.type === 'number');

  opts.table.rows.forEach((rawRow, rIdx) => {
    const z = rIdx % 2 === 1;
    rows.push(cols.map((col, cIdx) => {
      const v = rawRow[cIdx];
      if (v === null || v === undefined) return '';
      if (col.type === 'number' && typeof v === 'number' && Number.isFinite(v)) {
        numericTotals[cIdx] = (numericTotals[cIdx] ?? 0) + v;
        return { type: 'number', value: v, style: z ? 'currencyZebra' : 'currency' };
      }
      if (col.type === 'date' && (v instanceof Date || typeof v === 'string')) {
        return { type: 'date', value: v, style: 'date' };
      }
      if (col.type === 'boolean' && typeof v === 'boolean') {
        return { type: 'boolean', value: v, style: z ? 'textZebra' : 'text' };
      }
      return { type: 'string', value: String(v), style: z ? 'textZebra' : 'text' };
    }));
  });

  if (opts.table.rows.length > 0 && hasNumericData.some(Boolean)) {
    const dataEnd = rows.length;
    rows.push(cols.map((col, cIdx) => {
      if (cIdx === 0) return { type: 'string', value: 'Total', style: 'labelTotal' };
      if (col.type === 'number') {
        const colLetter = cellRef(1, cIdx + 1).replace(/\d+$/, '');
        return {
          type: 'formula',
          formula: `SUM(${colLetter}${dataStart}:${colLetter}${dataEnd})`,
          value: Math.round((numericTotals[cIdx]! + Number.EPSILON) * 100) / 100,
          style: 'currencyTotal',
        };
      }
      return { type: 'string', value: '', style: 'labelTotal' };
    }));
  }

  const metaRows: CellInput[][] = [
    [{ type: 'string', value: 'Export Metadata', style: 'title' }, ''],
    [],
    [{ type: 'string', value: 'Title', style: 'textBold' }, { type: 'string', value: opts.title, style: 'text' }],
    [{ type: 'string', value: 'Company', style: 'textBold' }, { type: 'string', value: opts.company, style: 'text' }],
    [{ type: 'string', value: 'Source Reference', style: 'textBold' }, { type: 'string', value: opts.sourceRef, style: 'text' }],
    [{ type: 'string', value: 'Rows Exported', style: 'textBold' }, { type: 'number', value: opts.table.rows.length, style: 'integer' }],
    [{ type: 'string', value: 'Generated (UTC)', style: 'textBold' }, { type: 'string', value: now.toISOString(), style: 'text' }],
  ];

  const sheets: SheetSpec[] = [
    {
      name: 'Report Data',
      rows,
      merges,
      freezeRow: 4,
      autoFilter: opts.table.rows.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + opts.table.rows.length, endCol: colCount } : undefined,
    },
    {
      name: 'Metadata',
      rows: metaRows,
      merges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
      colWidths: [22, 46],
    },
  ];

  const safeTitle = opts.title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'Tally_Export';
  return {
    reportType: 'table_export',
    title: opts.title,
    company: opts.company,
    fromDate: now.toISOString().slice(0, 10),
    toDate: now.toISOString().slice(0, 10),
    fileName: `${safeTitle}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      rowCount: opts.table.rows.length,
      columnCount: colCount,
      columns: cols.map(c => c.name),
    },
    warnings,
  };
}
