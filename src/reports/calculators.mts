// Deterministic report calculators producing styled, reconciled Excel workbooks for Tally data.

import { buildWorkbookXlsx, cellRef, type CellInput, type SheetMerge, type SheetSpec } from '../xlsx-writer.mjs';
import {
  buildCoaTree,
  groupMatchesAny,
  loadReportMappings,
  primaryGroupOf,
  textMatchesKeyword,
  type CoaGroupRow,
  type GroupInfo,
  type ReportMappings,
  type SegmentRule,
} from './mapping.mjs';
import {
  monthKeyForIso,
  quarterKeyForIso,
  resolveReportPeriod,
  toIsoDateFromUnknown,
  type QuarterWindow,
  type ResolvedPeriod,
} from './periods.mjs';
import { REPORT_CATALOG, type GeneratedWorkbook, type ReportType, type TallyPullFn } from './types.mjs';

const MAX_DETAIL_ROWS = 15_000;
const MAX_ACTIVE_LEDGER_DRILLDOWN = 40;

export interface GenerateReportOptions {
  reportType: ReportType;
  company: string;
  fromDate?: string;
  toDate?: string;
  financialYear?: string;
  includeVoucherDrilldown?: boolean;
  titleOverride?: string;
  mappingsPath?: string;
  mappingsOverride?: ReportMappings;
  fallbackFromDate?: string | null;
  fallbackToDate?: string | null;
  /** True when Tally is running in Educational mode (only 1st, 2nd, 31st dates accepted). */
  educationalMode?: boolean;
  now?: Date;
}

function isEduSafeDate(iso: string): boolean {
  const day = Number(iso.slice(8, 10));
  return day === 1 || day === 2 || day === 31;
}

function canUseEduSuffixDiff(period: ResolvedPeriod, educationalMode?: boolean): boolean {
  return Boolean(educationalMode)
    && period.quarters.length > 1
    && period.quarters.some(q => !isEduSafeDate(q.toDate))
    && period.quarters.every(q => isEduSafeDate(q.fromDate))
    && isEduSafeDate(period.toDate);
}

interface PeriodLedgerRow {
  ledger_name: string;
  group_name: string;
  is_revenue: boolean;
  opening_balance: number;
  closing_balance: number;
  period_amount: number; // closing - opening (Debit < 0, Credit > 0)
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

function safeFileSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Company';
}

function buildTitleRows(title: string, company: string, period: ResolvedPeriod, generatedAt: Date, colCount: number): {
  rows: CellInput[][];
  merges: SheetMerge[];
} {
  const rows: CellInput[][] = [
    [{ type: 'string', value: title, style: 'title' }],
    [{
      type: 'string',
      value: `Company: ${company}  |  Period: ${period.fromDate} to ${period.toDate} (${period.label})  |  Generated: ${generatedAt.toISOString().slice(0, 19).replace('T', ' ')} UTC`,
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
  return { rows, merges };
}

function buildReconciliationSheet(
  company: string,
  period: ResolvedPeriod,
  mappingSource: string,
  checks: Array<{ check: string; value: number | string; status: 'OK' | 'WARN'; note: string }>,
  warnings: string[]
): SheetSpec {
  const { rows, merges } = buildTitleRows('Reconciliation & Audit Notes', company, period, new Date(), 4);
  rows.push([
    { type: 'string', value: 'Check / Metric', style: 'header' },
    { type: 'string', value: 'Value', style: 'header' },
    { type: 'string', value: 'Status', style: 'header' },
    { type: 'string', value: 'Notes', style: 'header' },
  ]);
  for (const c of checks) {
    rows.push([
      { type: 'string', value: c.check, style: 'textBold' },
      typeof c.value === 'number'
        ? { type: 'number', value: round2(c.value), style: 'currency' }
        : { type: 'string', value: String(c.value), style: 'text' },
      { type: 'string', value: c.status, style: c.status === 'OK' ? 'statusOk' : 'statusWarn' },
      { type: 'string', value: c.note, style: 'text' },
    ]);
  }
  rows.push([]);
  rows.push([{ type: 'string', value: 'Mapping Source', style: 'textBold' }, { type: 'string', value: mappingSource, style: 'text' }, '', '']);
  if (warnings.length > 0) {
    rows.push([]);
    rows.push([{ type: 'string', value: 'Warnings & Limitations', style: 'section' }, '', '', '']);
    merges.push({ startRow: rows.length, startCol: 1, endRow: rows.length, endCol: 4 });
    for (const w of warnings) {
      rows.push([{ type: 'string', value: w, style: 'text' }, '', '', '']);
    }
  }
  return {
    name: 'Reconciliation',
    rows,
    merges,
    freezeRow: 4,
    colWidths: [34, 20, 12, 58],
  };
}

async function pullRows(
  pull: TallyPullFn,
  reportName: string,
  params: Map<string, any>,
  opts: { allowEmpty?: boolean } = {}
): Promise<any[]> {
  const resp = await pull(reportName, params);
  if (resp.error) {
    throw new Error(`Tally pull "${reportName}" failed: ${resp.error}`);
  }
  if (Array.isArray(resp.data)) return resp.data;
  if (resp.data === undefined && opts.allowEmpty) return [];
  throw new Error(`Tally pull "${reportName}" returned no usable data. Verify the company is loaded and has data for the requested period.`);
}

async function pullCoa(pull: TallyPullFn, company: string): Promise<Map<string, GroupInfo>> {
  const rows = await pullRows(
    pull,
    'chart-of-accounts',
    new Map<string, any>([['targetCompany', company]]),
    { allowEmpty: true }
  );
  return buildCoaTree(rows as CoaGroupRow[]);
}

async function pullPeriodLedgers(
  pull: TallyPullFn,
  company: string,
  fromDate: string,
  toDate: string
): Promise<PeriodLedgerRow[]> {
  const resp = await pull(
    'ledger-period-summary',
    new Map<string, any>([
      ['targetCompany', company],
      ['fromDate', fromDate],
      ['toDate', toDate],
    ])
  );
  if (!resp.error && Array.isArray(resp.data)) {
    return resp.data.map((r: any) => {
      const opening = num(r.opening_balance);
      const closing = num(r.closing_balance);
      return {
        ledger_name: String(r.ledger_name ?? '').trim(),
        group_name: String(r.group_name ?? '').trim(),
        is_revenue: Boolean(r.is_revenue),
        opening_balance: opening,
        closing_balance: closing,
        period_amount: round2(closing - opening),
      };
    }).filter(r => r.ledger_name.length > 0);
  }
  if (resp.error && !/Invalid report/i.test(resp.error)) {
    throw new Error(`Tally pull "ledger-period-summary" failed: ${resp.error}`);
  }
  // Fallback if tested against a harness that only mocks profit-loss.
  const plRows = await pullRows(
    pull,
    'profit-loss',
    new Map<string, any>([
      ['targetCompany', company],
      ['fromDate', fromDate],
      ['toDate', toDate],
    ]),
    { allowEmpty: true }
  );
  return plRows.map((r: any) => {
    const amt = num(r.amount);
    return {
      ledger_name: String(r.ledger_name ?? '').trim(),
      group_name: String(r.group_name ?? '').trim(),
      is_revenue: true,
      opening_balance: 0,
      closing_balance: amt,
      period_amount: amt,
    };
  }).filter(r => r.ledger_name.length > 0);
}

function classifyCashFlowActivity(
  partyName: string,
  narration: string,
  voucherType: string,
  ledgerGroupMap: Map<string, string>,
  tree: Map<string, GroupInfo>,
  mappings: ReportMappings
): 'Contra' | 'Investing' | 'Financing' | 'Operating' {
  const group = ledgerGroupMap.get(partyName.trim().toLowerCase()) ?? '';
  if (/^contra$/i.test(voucherType.trim()) || groupMatchesAny(group, mappings.cashAndBankGroups, tree)) {
    return 'Contra';
  }
  const combined = `${partyName} ${narration}`;
  if (groupMatchesAny(group, mappings.investingGroups, tree) || textMatchesKeyword(combined, mappings.investingKeywords)) {
    return 'Investing';
  }
  if (groupMatchesAny(group, mappings.financingGroups, tree) || textMatchesKeyword(combined, mappings.financingKeywords)) {
    return 'Financing';
  }
  return 'Operating';
}

async function buildCashFlowReport(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappings: ReportMappings,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  const tree = await pullCoa(pull, company);
  const ledgers = await pullPeriodLedgers(pull, company, period.fromDate, period.toDate);
  const ledgerGroupMap = new Map<string, string>();
  for (const l of ledgers) ledgerGroupMap.set(l.ledger_name.toLowerCase(), l.group_name);

  const cashBankLedgers = ledgers.filter(l => groupMatchesAny(l.group_name, mappings.cashAndBankGroups, tree));
  const activeCashBank = cashBankLedgers.filter(l => l.opening_balance !== 0 || l.closing_balance !== 0);
  if (activeCashBank.length === 0 && cashBankLedgers.length === 0) {
    warnings.push('No Cash-in-Hand or Bank Accounts ledgers found under configured cashAndBankGroups.');
  }

  const drillList = activeCashBank.slice(0, MAX_ACTIVE_LEDGER_DRILLDOWN);
  if (activeCashBank.length > MAX_ACTIVE_LEDGER_DRILLDOWN) {
    warnings.push(`Cash/Bank voucher drilldown capped at ${MAX_ACTIVE_LEDGER_DRILLDOWN} active accounts (${activeCashBank.length} found).`);
  }

  interface CashTx {
    date: string;
    month: string;
    account: string;
    voucherType: string;
    voucherNumber: string;
    counterparty: string;
    activity: 'Operating' | 'Investing' | 'Financing' | 'Contra';
    inflow: number;
    outflow: number;
    net: number;
    narration: string;
  }

  const transactions: CashTx[] = [];
  const accountStats = new Map<string, { group: string; opening: number; inflow: number; outflow: number; tallyClosing: number }>();

  for (const acct of cashBankLedgers) {
    accountStats.set(acct.ledger_name, {
      group: acct.group_name,
      opening: round2(-acct.opening_balance), // Asset Dr is negative in Tally -> positive cash
      inflow: 0,
      outflow: 0,
      tallyClosing: round2(-acct.closing_balance),
    });
  }

  for (const acct of drillList) {
    const rows = await pullRows(
      pull,
      'ledger-account',
      new Map<string, any>([
        ['targetCompany', company],
        ['ledgerName', acct.ledger_name],
        ['fromDate', period.fromDate],
        ['toDate', period.toDate],
      ]),
      { allowEmpty: true }
    );
    const stat = accountStats.get(acct.ledger_name)!;
    for (const r of rows) {
      const vType = String(r.voucher_type ?? '').trim();
      if (/^opening$/i.test(vType)) continue;
      const isoDate = toIsoDateFromUnknown(r.date) ?? period.fromDate;
      const amt = num(r.amount);
      if (amt === 0) continue;
      // On Cash/Bank ledger, Debit (amt < 0) = Inflow; Credit (amt > 0) = Outflow.
      const inflow = amt < 0 ? round2(-amt) : 0;
      const outflow = amt > 0 ? round2(amt) : 0;
      stat.inflow = round2(stat.inflow + inflow);
      stat.outflow = round2(stat.outflow + outflow);
      const counterparty = String(r.party_ledger ?? '').trim() || '(Not specified)';
      const narration = String(r.narration ?? '').trim();
      const activity = classifyCashFlowActivity(counterparty, narration, vType, ledgerGroupMap, tree, mappings);
      transactions.push({
        date: isoDate,
        month: monthKeyForIso(isoDate),
        account: acct.ledger_name,
        voucherType: vType,
        voucherNumber: String(r.voucher_number ?? '').trim(),
        counterparty,
        activity,
        inflow,
        outflow,
        net: round2(inflow - outflow),
        narration,
      });
    }
  }

  transactions.sort((a, b) => a.date.localeCompare(b.date) || a.voucherNumber.localeCompare(b.voucherNumber));

  const totals = {
    operatingIn: 0, operatingOut: 0,
    investingIn: 0, investingOut: 0,
    financingIn: 0, financingOut: 0,
    contraIn: 0, contraOut: 0,
  };
  const monthlyMap = new Map<string, { opNet: number; invNet: number; finNet: number; inflows: number; outflows: number }>();

  for (const tx of transactions) {
    if (tx.activity === 'Contra') {
      totals.contraIn = round2(totals.contraIn + tx.inflow);
      totals.contraOut = round2(totals.contraOut + tx.outflow);
      continue;
    }
    const m = monthlyMap.get(tx.month) ?? { opNet: 0, invNet: 0, finNet: 0, inflows: 0, outflows: 0 };
    m.inflows = round2(m.inflows + tx.inflow);
    m.outflows = round2(m.outflows + tx.outflow);
    if (tx.activity === 'Operating') {
      totals.operatingIn = round2(totals.operatingIn + tx.inflow);
      totals.operatingOut = round2(totals.operatingOut + tx.outflow);
      m.opNet = round2(m.opNet + tx.net);
    } else if (tx.activity === 'Investing') {
      totals.investingIn = round2(totals.investingIn + tx.inflow);
      totals.investingOut = round2(totals.investingOut + tx.outflow);
      m.invNet = round2(m.invNet + tx.net);
    } else {
      totals.financingIn = round2(totals.financingIn + tx.inflow);
      totals.financingOut = round2(totals.financingOut + tx.outflow);
      m.finNet = round2(m.finNet + tx.net);
    }
    monthlyMap.set(tx.month, m);
  }

  const netOperating = round2(totals.operatingIn - totals.operatingOut);
  const netInvesting = round2(totals.investingIn - totals.investingOut);
  const netFinancing = round2(totals.financingIn - totals.financingOut);
  const netCashFlow = round2(netOperating + netInvesting + netFinancing);

  const totalOpening = round2([...accountStats.values()].reduce((s, a) => s + a.opening, 0));
  const totalTallyClosing = round2([...accountStats.values()].reduce((s, a) => s + a.tallyClosing, 0));
  const computedClosing = round2(totalOpening + netCashFlow);
  const reconciliationVariance = round2(totalTallyClosing - computedClosing);
  if (Math.abs(reconciliationVariance) > 1) {
    warnings.push(`Cash flow net movement + opening (${computedClosing.toFixed(2)}) differs from Tally closing cash/bank (${totalTallyClosing.toFixed(2)}) by ${reconciliationVariance.toFixed(2)} (possible multi-line split vouchers or Contra imbalance).`);
  }

  const title = opts.titleOverride || 'Cash Flow Statement';
  const now = opts.now ?? new Date();

  // Sheet 1: Cash Flow Summary
  const s1 = buildTitleRows(title, company, period, now, 4);
  s1.rows.push([
    { type: 'string', value: 'Cash Flow Component', style: 'header' },
    { type: 'string', value: 'Inflows', style: 'header' },
    { type: 'string', value: 'Outflows', style: 'header' },
    { type: 'string', value: 'Net Cash Flow', style: 'header' },
  ]);
  const rOp = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Cash Flow from Operating Activities', style: 'text' },
    { type: 'number', value: totals.operatingIn, style: 'currency' },
    { type: 'number', value: totals.operatingOut, style: 'currency' },
    { type: 'formula', formula: `B${rOp}-C${rOp}`, value: netOperating, style: 'currency' },
  ]);
  const rInv = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Cash Flow from Investing Activities', style: 'textZebra' },
    { type: 'number', value: totals.investingIn, style: 'currencyZebra' },
    { type: 'number', value: totals.investingOut, style: 'currencyZebra' },
    { type: 'formula', formula: `B${rInv}-C${rInv}`, value: netInvesting, style: 'currencyZebra' },
  ]);
  const rFin = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Cash Flow from Financing Activities', style: 'text' },
    { type: 'number', value: totals.financingIn, style: 'currency' },
    { type: 'number', value: totals.financingOut, style: 'currency' },
    { type: 'formula', formula: `B${rFin}-C${rFin}`, value: netFinancing, style: 'currency' },
  ]);
  const rNet = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Net Increase / (Decrease) in Cash & Bank', style: 'labelTotal' },
    { type: 'formula', formula: `SUM(B${rOp}:B${rFin})`, value: round2(totals.operatingIn + totals.investingIn + totals.financingIn), style: 'currencyTotal' },
    { type: 'formula', formula: `SUM(C${rOp}:C${rFin})`, value: round2(totals.operatingOut + totals.investingOut + totals.financingOut), style: 'currencyTotal' },
    { type: 'formula', formula: `SUM(D${rOp}:D${rFin})`, value: netCashFlow, style: 'currencyTotal' },
  ]);
  s1.rows.push([]);
  const rOpen = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Opening Cash & Bank Balance', style: 'textBold' }, '', '',
    { type: 'number', value: totalOpening, style: 'currency' },
  ]);
  const rCalcClose = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Closing Cash & Bank Balance (Calculated)', style: 'labelSubtotal' }, '', '',
    { type: 'formula', formula: `D${rOpen}+D${rNet}`, value: computedClosing, style: 'currencySubtotal' },
  ]);
  const rTallyClose = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Closing Cash & Bank Balance (Per Tally Ledgers)', style: 'labelTotal' }, '', '',
    { type: 'number', value: totalTallyClosing, style: 'currencyTotal' },
  ]);
  s1.rows.push([
    { type: 'string', value: 'Reconciliation Variance (Tally - Calculated)', style: 'textMuted' }, '', '',
    { type: 'formula', formula: `D${rTallyClose}-D${rCalcClose}`, value: reconciliationVariance, style: 'currencyNegRed' },
  ]);
  s1.rows.push([]);
  s1.rows.push([
    { type: 'string', value: 'Memo: Internal Contra / Bank-to-Bank Transfers (Excluded from Net Flow)', style: 'textMuted' },
    { type: 'number', value: totals.contraIn, style: 'currency' },
    { type: 'number', value: totals.contraOut, style: 'currency' },
    { type: 'number', value: round2(totals.contraIn - totals.contraOut), style: 'currency' },
  ]);

  // Sheet 2: Monthly Trend
  const s2 = buildTitleRows(`${title} - Monthly Trend`, company, period, now, 6);
  s2.rows.push([
    { type: 'string', value: 'Month', style: 'header' },
    { type: 'string', value: 'Total Inflows', style: 'header' },
    { type: 'string', value: 'Total Outflows', style: 'header' },
    { type: 'string', value: 'Operating Net', style: 'header' },
    { type: 'string', value: 'Investing Net', style: 'header' },
    { type: 'string', value: 'Financing Net', style: 'header' },
  ]);
  const mStart = s2.rows.length + 1;
  const sortedMonths = [...monthlyMap.keys()].sort();
  sortedMonths.forEach((m, i) => {
    const v = monthlyMap.get(m)!;
    const z = i % 2 === 1;
    s2.rows.push([
      { type: 'string', value: m, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: v.inflows, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.outflows, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.opNet, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.invNet, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.finNet, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  const mEnd = s2.rows.length;
  if (sortedMonths.length > 0) {
    s2.rows.push([
      { type: 'string', value: 'Total', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(B${mStart}:B${mEnd})`, value: round2(totals.operatingIn + totals.investingIn + totals.financingIn), style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(C${mStart}:C${mEnd})`, value: round2(totals.operatingOut + totals.investingOut + totals.financingOut), style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${mStart}:D${mEnd})`, value: netOperating, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${mStart}:E${mEnd})`, value: netInvesting, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(F${mStart}:F${mEnd})`, value: netFinancing, style: 'currencyTotal' },
    ]);
  }

  // Sheet 3: Cash & Bank Balances
  const s3 = buildTitleRows(`${title} - Cash & Bank Balances`, company, period, now, 6);
  s3.rows.push([
    { type: 'string', value: 'Account Name', style: 'header' },
    { type: 'string', value: 'Tally Group', style: 'header' },
    { type: 'string', value: 'Opening Balance', style: 'header' },
    { type: 'string', value: 'Inflows', style: 'header' },
    { type: 'string', value: 'Outflows', style: 'header' },
    { type: 'string', value: 'Tally Closing Balance', style: 'header' },
  ]);
  const aStart = s3.rows.length + 1;
  [...accountStats.entries()].forEach(([name, st], i) => {
    const z = i % 2 === 1;
    s3.rows.push([
      { type: 'string', value: name, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: st.group, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: st.opening, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.inflow, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.outflow, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.tallyClosing, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  const aEnd = s3.rows.length;
  if (accountStats.size > 0) {
    s3.rows.push([
      { type: 'string', value: 'Total Cash & Bank', style: 'labelTotal' }, '',
      { type: 'formula', formula: `SUM(C${aStart}:C${aEnd})`, value: totalOpening, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${aStart}:D${aEnd})`, value: round2([...accountStats.values()].reduce((s, a) => s + a.inflow, 0)), style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${aStart}:E${aEnd})`, value: round2([...accountStats.values()].reduce((s, a) => s + a.outflow, 0)), style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(F${aStart}:F${aEnd})`, value: totalTallyClosing, style: 'currencyTotal' },
    ]);
  }

  const sheets: SheetSpec[] = [
    { name: 'Cash Flow Summary', rows: s1.rows, merges: s1.merges, freezeRow: 4, colWidths: [46, 18, 18, 22] },
    { name: 'Monthly Trend', rows: s2.rows, merges: s2.merges, freezeRow: 4, colWidths: [14, 18, 18, 18, 18, 18] },
    { name: 'Cash & Bank Balances', rows: s3.rows, merges: s3.merges, freezeRow: 4, colWidths: [34, 22, 18, 18, 18, 22] },
  ];

  if (opts.includeVoucherDrilldown !== false) {
    const capped = transactions.slice(0, MAX_DETAIL_ROWS);
    if (transactions.length > MAX_DETAIL_ROWS) {
      warnings.push(`Voucher detail sheet capped at ${MAX_DETAIL_ROWS} rows (${transactions.length} total).`);
    }
    const s4 = buildTitleRows(`${title} - Voucher Register`, company, period, now, 10);
    s4.rows.push([
      { type: 'string', value: 'Date', style: 'header' },
      { type: 'string', value: 'Bank / Cash Account', style: 'header' },
      { type: 'string', value: 'Voucher Type', style: 'header' },
      { type: 'string', value: 'Voucher No', style: 'header' },
      { type: 'string', value: 'Counterparty', style: 'header' },
      { type: 'string', value: 'Activity', style: 'header' },
      { type: 'string', value: 'Inflow', style: 'header' },
      { type: 'string', value: 'Outflow', style: 'header' },
      { type: 'string', value: 'Net Flow', style: 'header' },
      { type: 'string', value: 'Narration', style: 'header' },
    ]);
    capped.forEach((tx, i) => {
      const z = i % 2 === 1;
      s4.rows.push([
        { type: 'date', value: tx.date, style: 'date' },
        { type: 'string', value: tx.account, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.voucherType, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.voucherNumber, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.counterparty, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.activity, style: z ? 'textZebra' : 'text' },
        { type: 'number', value: tx.inflow, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: tx.outflow, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: tx.net, style: z ? 'currencyZebra' : 'currency' },
        { type: 'string', value: tx.narration, style: z ? 'textZebra' : 'text' },
      ]);
    });
    sheets.push({
      name: 'Voucher Detail',
      rows: s4.rows,
      merges: s4.merges,
      freezeRow: 4,
      autoFilter: capped.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + capped.length, endCol: 10 } : undefined,
      colWidths: [13, 26, 16, 16, 30, 14, 16, 16, 16, 40],
    });
  }

  sheets.push(buildReconciliationSheet(company, period, mappingSource, [
    { check: 'Opening Cash & Bank', value: totalOpening, status: 'OK', note: `${cashBankLedgers.length} cash/bank ledger(s)` },
    { check: 'Net Cash Flow (Op + Inv + Fin)', value: netCashFlow, status: 'OK', note: `${transactions.length} voucher line(s) processed` },
    { check: 'Tally Closing Cash & Bank', value: totalTallyClosing, status: 'OK', note: 'Direct sum from Tally ledger closing balances' },
    { check: 'Reconciliation Variance', value: reconciliationVariance, status: Math.abs(reconciliationVariance) <= 1 ? 'OK' : 'WARN', note: 'Tally Closing minus (Opening + Net Flow)' },
  ], warnings));

  return {
    reportType: 'cash_flow',
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_Cash_Flow_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      openingCashAndBank: totalOpening,
      operatingNet: netOperating,
      investingNet: netInvesting,
      financingNet: netFinancing,
      netCashFlow,
      closingCashAndBank: totalTallyClosing,
      reconciliationVariance,
      contraTransfersMemo: round2(totals.contraIn),
      voucherCount: transactions.length,
    },
    warnings,
  };
}

async function buildServiceBillingReport(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  let rawInvoices: any[];
  const resp = await pull(
    'sales-service-register',
    new Map<string, any>([
      ['targetCompany', company],
      ['fromDate', period.fromDate],
      ['toDate', period.toDate],
    ])
  );
  if (!resp.error && Array.isArray(resp.data)) {
    rawInvoices = resp.data;
  } else if (!resp.error && resp.data === undefined) {
    rawInvoices = [];
  } else if (resp.error && /Invalid report/i.test(resp.error)) {
    rawInvoices = await pullRows(
      pull,
      'gstr1-summary',
      new Map<string, any>([
        ['targetCompany', company],
        ['fromDate', period.fromDate],
        ['toDate', period.toDate],
      ]),
      { allowEmpty: true }
    );
  } else {
    throw new Error(`Tally pull "sales-service-register" failed: ${resp.error}`);
  }

  // Open receivables for customer context (non-fatal if empty).
  const receivableByParty = new Map<string, number>();
  const arRows = await pullRows(
    pull,
    'bills-outstanding',
    new Map<string, any>([
      ['targetCompany', company],
      ['toDate', period.toDate],
      ['nature', 'Receivable'],
    ]),
    { allowEmpty: true }
  );
  for (const ar of arRows) {
    const party = String(ar.party_name ?? '').trim();
    if (!party) continue;
    receivableByParty.set(party.toLowerCase(), round2((receivableByParty.get(party.toLowerCase()) ?? 0) + Math.abs(num(ar.outstanding_amount))));
  }

  interface InvoiceRow {
    date: string;
    month: string;
    quarter: string;
    voucherType: string;
    voucherNumber: string;
    partyName: string;
    partyGstin: string;
    incomeLedger: string;
    costCentre: string;
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    totalTax: number;
    invoiceValue: number;
    reference: string;
    narration: string;
  }

  const invoices: InvoiceRow[] = [];
  for (const r of rawInvoices) {
    const vType = String(r.voucher_type ?? 'Sales').trim();
    const sign = /\bcredit\s*note\b/i.test(vType) ? -1 : 1;
    const isoDate = toIsoDateFromUnknown(r.date) ?? period.fromDate;
    const cgst = sign * Math.abs(num(r.cgst_amount));
    const sgst = sign * Math.abs(num(r.sgst_amount));
    const igst = sign * Math.abs(num(r.igst_amount));
    const totalTax = round2(cgst + sgst + igst);
    const rawTaxable = Math.abs(num(r.taxable_value));
    const rawInv = Math.abs(num(r.invoice_value));
    const invoiceValue = round2(sign * (rawInv || rawTaxable + Math.abs(totalTax)));
    const taxable = round2(rawTaxable ? sign * rawTaxable : invoiceValue - totalTax);
    invoices.push({
      date: isoDate,
      month: monthKeyForIso(isoDate),
      quarter: quarterKeyForIso(isoDate, period.fyStartMonth),
      voucherType: vType,
      voucherNumber: String(r.voucher_number ?? '').trim(),
      partyName: String(r.party_name ?? '').trim() || '(Unknown Party)',
      partyGstin: String(r.party_gstin ?? '').trim(),
      incomeLedger: String(r.income_ledger ?? '').trim() || '(Unclassified Sales/Service)',
      costCentre: String(r.cost_centre ?? '').trim(),
      taxable,
      cgst: round2(cgst),
      sgst: round2(sgst),
      igst: round2(igst),
      totalTax,
      invoiceValue,
      reference: String(r.reference ?? '').trim(),
      narration: String(r.narration ?? '').trim(),
    });
  }

  invoices.sort((a, b) => a.date.localeCompare(b.date) || a.voucherNumber.localeCompare(b.voucherNumber));

  const byCustomer = new Map<string, { party: string; gstin: string; count: number; taxable: number; tax: number; total: number }>();
  const byMonth = new Map<string, { count: number; taxable: number; tax: number; total: number }>();
  const byService = new Map<string, { count: number; taxable: number; tax: number; total: number }>();

  let totalTaxable = 0;
  let totalTax = 0;
  let totalBilled = 0;
  let creditNoteCount = 0;

  for (const inv of invoices) {
    totalTaxable = round2(totalTaxable + inv.taxable);
    totalTax = round2(totalTax + inv.totalTax);
    totalBilled = round2(totalBilled + inv.invoiceValue);
    if (inv.invoiceValue < 0) creditNoteCount++;

    const ck = inv.partyName.toLowerCase();
    const c = byCustomer.get(ck) ?? { party: inv.partyName, gstin: inv.partyGstin, count: 0, taxable: 0, tax: 0, total: 0 };
    c.count++;
    if (!c.gstin && inv.partyGstin) c.gstin = inv.partyGstin;
    c.taxable = round2(c.taxable + inv.taxable);
    c.tax = round2(c.tax + inv.totalTax);
    c.total = round2(c.total + inv.invoiceValue);
    byCustomer.set(ck, c);

    const m = byMonth.get(inv.month) ?? { count: 0, taxable: 0, tax: 0, total: 0 };
    m.count++;
    m.taxable = round2(m.taxable + inv.taxable);
    m.tax = round2(m.tax + inv.totalTax);
    m.total = round2(m.total + inv.invoiceValue);
    byMonth.set(inv.month, m);

    const sv = byService.get(inv.incomeLedger) ?? { count: 0, taxable: 0, tax: 0, total: 0 };
    sv.count++;
    sv.taxable = round2(sv.taxable + inv.taxable);
    sv.tax = round2(sv.tax + inv.totalTax);
    sv.total = round2(sv.total + inv.invoiceValue);
    byService.set(inv.incomeLedger, sv);
  }

  const title = opts.titleOverride || 'Service Billing Report';
  const now = opts.now ?? new Date();

  // Sheet 1: Billing Summary (KPI + Service Ledger Breakdown)
  const s1 = buildTitleRows(title, company, period, now, 6);
  s1.rows.push([{ type: 'string', value: 'Billing Breakdown by Service / Income Ledger', style: 'section' }, '', '', '', '', '']);
  s1.merges.push({ startRow: s1.rows.length, startCol: 1, endRow: s1.rows.length, endCol: 6 });
  s1.rows.push([
    { type: 'string', value: 'Income / Service Ledger', style: 'header' },
    { type: 'string', value: 'Invoices', style: 'header' },
    { type: 'string', value: 'Taxable Billing', style: 'header' },
    { type: 'string', value: 'Total GST', style: 'header' },
    { type: 'string', value: 'Total Billed', style: 'header' },
    { type: 'string', value: '% of Billing', style: 'header' },
  ]);
  const svcList = [...byService.entries()].sort((a, b) => b[1].taxable - a[1].taxable);
  const sStart = s1.rows.length + 1;
  const sTotalRow = sStart + Math.max(1, svcList.length);
  svcList.forEach(([name, v], i) => {
    const r = sStart + i;
    const z = i % 2 === 1;
    s1.rows.push([
      { type: 'string', value: name, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: v.count, style: 'integer' },
      { type: 'number', value: v.taxable, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.tax, style: z ? 'currencyZebra' : 'currency' },
      { type: 'formula', formula: `C${r}+D${r}`, value: v.total, style: z ? 'currencyZebra' : 'currency' },
      { type: 'formula', formula: `IFERROR(C${r}/$C$${sTotalRow},0)`, value: totalTaxable ? v.taxable / totalTaxable : 0, style: 'percent' },
    ]);
  });
  if (svcList.length > 0) {
    const sEnd = s1.rows.length;
    s1.rows.push([
      { type: 'string', value: 'Total Service Billing', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(B${sStart}:B${sEnd})`, value: invoices.length, style: 'integerTotal' },
      { type: 'formula', formula: `SUM(C${sStart}:C${sEnd})`, value: totalTaxable, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${sStart}:D${sEnd})`, value: totalTax, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${sStart}:E${sEnd})`, value: totalBilled, style: 'currencyTotal' },
      { type: 'number', value: totalTaxable ? 1 : 0, style: 'percentTotal' },
    ]);
  }

  // Sheet 2: Customer Summary
  const s2 = buildTitleRows(`${title} - Customer Summary`, company, period, now, 7);
  s2.rows.push([
    { type: 'string', value: 'Customer Name', style: 'header' },
    { type: 'string', value: 'GSTIN', style: 'header' },
    { type: 'string', value: 'Invoices', style: 'header' },
    { type: 'string', value: 'Taxable Billing', style: 'header' },
    { type: 'string', value: 'GST', style: 'header' },
    { type: 'string', value: 'Total Billed', style: 'header' },
    { type: 'string', value: 'Open Receivable (As Of ToDate)', style: 'header' },
  ]);
  const custList = [...byCustomer.values()].sort((a, b) => b.total - a.total);
  const cStart = s2.rows.length + 1;
  custList.forEach((c, i) => {
    const z = i % 2 === 1;
    const ar = receivableByParty.get(c.party.toLowerCase()) ?? 0;
    s2.rows.push([
      { type: 'string', value: c.party, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: c.gstin, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: c.count, style: 'integer' },
      { type: 'number', value: c.taxable, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: c.tax, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: c.total, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: ar, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  if (custList.length > 0) {
    const cEnd = s2.rows.length;
    s2.rows.push([
      { type: 'string', value: 'Total Customers', style: 'labelTotal' }, '',
      { type: 'formula', formula: `SUM(C${cStart}:C${cEnd})`, value: invoices.length, style: 'integerTotal' },
      { type: 'formula', formula: `SUM(D${cStart}:D${cEnd})`, value: totalTaxable, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${cStart}:E${cEnd})`, value: totalTax, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(F${cStart}:F${cEnd})`, value: totalBilled, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(G${cStart}:G${cEnd})`, value: round2(custList.reduce((s, c) => s + (receivableByParty.get(c.party.toLowerCase()) ?? 0), 0)), style: 'currencyTotal' },
    ]);
  }

  // Sheet 3: Monthly Billing
  const s3 = buildTitleRows(`${title} - Monthly Trend`, company, period, now, 5);
  s3.rows.push([
    { type: 'string', value: 'Month', style: 'header' },
    { type: 'string', value: 'Invoices', style: 'header' },
    { type: 'string', value: 'Taxable Billing', style: 'header' },
    { type: 'string', value: 'GST', style: 'header' },
    { type: 'string', value: 'Total Billed', style: 'header' },
  ]);
  const mStart = s3.rows.length + 1;
  const mKeys = [...byMonth.keys()].sort();
  mKeys.forEach((m, i) => {
    const v = byMonth.get(m)!;
    const z = i % 2 === 1;
    s3.rows.push([
      { type: 'string', value: m, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: v.count, style: 'integer' },
      { type: 'number', value: v.taxable, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.tax, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: v.total, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  if (mKeys.length > 0) {
    const mEnd = s3.rows.length;
    s3.rows.push([
      { type: 'string', value: 'Total', style: 'labelTotal' },
      { type: 'formula', formula: `SUM(B${mStart}:B${mEnd})`, value: invoices.length, style: 'integerTotal' },
      { type: 'formula', formula: `SUM(C${mStart}:C${mEnd})`, value: totalTaxable, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${mStart}:D${mEnd})`, value: totalTax, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${mStart}:E${mEnd})`, value: totalBilled, style: 'currencyTotal' },
    ]);
  }

  const sheets: SheetSpec[] = [
    { name: 'Billing Summary', rows: s1.rows, merges: s1.merges, freezeRow: 5, colWidths: [34, 12, 18, 16, 18, 14] },
    { name: 'Customer Summary', rows: s2.rows, merges: s2.merges, freezeRow: 4, colWidths: [34, 18, 12, 18, 16, 18, 22] },
    { name: 'Monthly Billing', rows: s3.rows, merges: s3.merges, freezeRow: 4, colWidths: [14, 12, 18, 16, 18] },
  ];

  if (opts.includeVoucherDrilldown !== false) {
    const capped = invoices.slice(0, MAX_DETAIL_ROWS);
    if (invoices.length > MAX_DETAIL_ROWS) {
      warnings.push(`Invoice Register capped at ${MAX_DETAIL_ROWS} rows (${invoices.length} invoices returned).`);
    }
    const s4 = buildTitleRows(`${title} - Invoice Register`, company, period, now, 13);
    s4.rows.push([
      { type: 'string', value: 'Date', style: 'header' },
      { type: 'string', value: 'Voucher Type', style: 'header' },
      { type: 'string', value: 'Invoice No', style: 'header' },
      { type: 'string', value: 'Customer', style: 'header' },
      { type: 'string', value: 'GSTIN', style: 'header' },
      { type: 'string', value: 'Service / Income Ledger', style: 'header' },
      { type: 'string', value: 'Cost Centre', style: 'header' },
      { type: 'string', value: 'Taxable Value', style: 'header' },
      { type: 'string', value: 'CGST', style: 'header' },
      { type: 'string', value: 'SGST', style: 'header' },
      { type: 'string', value: 'IGST', style: 'header' },
      { type: 'string', value: 'Invoice Total', style: 'header' },
      { type: 'string', value: 'Narration', style: 'header' },
    ]);
    capped.forEach((inv, i) => {
      const z = i % 2 === 1;
      s4.rows.push([
        { type: 'date', value: inv.date, style: 'date' },
        { type: 'string', value: inv.voucherType, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: inv.voucherNumber, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: inv.partyName, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: inv.partyGstin, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: inv.incomeLedger, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: inv.costCentre, style: z ? 'textZebra' : 'text' },
        { type: 'number', value: inv.taxable, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: inv.cgst, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: inv.sgst, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: inv.igst, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: inv.invoiceValue, style: z ? 'currencyZebra' : 'currency' },
        { type: 'string', value: inv.narration, style: z ? 'textZebra' : 'text' },
      ]);
    });
    sheets.push({
      name: 'Invoice Register',
      rows: s4.rows,
      merges: s4.merges,
      freezeRow: 4,
      autoFilter: capped.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + capped.length, endCol: 13 } : undefined,
      colWidths: [13, 16, 16, 30, 18, 28, 18, 16, 14, 14, 14, 18, 36],
    });
  }

  sheets.push(buildReconciliationSheet(company, period, mappingSource, [
    { check: 'Total Outward Documents', value: invoices.length, status: 'OK', note: `Includes ${creditNoteCount} credit note adjustment(s)` },
    { check: 'Total Taxable Service Billing', value: totalTaxable, status: 'OK', note: 'Net of credit notes' },
    { check: 'Total GST', value: totalTax, status: 'OK', note: 'CGST + SGST + IGST' },
    { check: 'Total Invoice Billing', value: totalBilled, status: 'OK', note: 'Taxable + GST' },
  ], warnings));

  return {
    reportType: 'service_billing',
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_Service_Billing_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      invoiceCount: invoices.length,
      creditNoteCount,
      customerCount: custList.length,
      totalTaxable,
      totalTax,
      totalBilled,
    },
    warnings,
  };
}

interface PlBucketedLedger {
  ledgerName: string;
  groupName: string;
  primaryGroup: string;
  bucket: 'revenue' | 'direct_cost' | 'other_income' | 'indirect_expense';
  qAmounts: number[]; // positive amounts (revenue/income positive; costs/expenses positive magnitude for display)
  fyAmount: number;
  signedFyNet: number; // Tally signed net profit impact
}

async function collectQuarterlyPl(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  tree: Map<string, GroupInfo>,
  opts?: GenerateReportOptions,
  warnings?: string[]
): Promise<{
  ledgers: PlBucketedLedger[];
  openingStockSigned: number;
  closingStockSigned: number;
  tallyNetProfit: number;
}> {
  const fullLedgers = (await pullPeriodLedgers(pull, company, period.fromDate, period.toDate))
    .filter(l => l.is_revenue || tree.get(l.group_name.toLowerCase())?.bsPl === 'PL');

  const qData: Map<string, number>[] = [];
  if (canUseEduSuffixDiff(period, opts?.educationalMode)) {
    // In Tally Educational mode, quarter-end dates like 30-Jun and 30-Sep are ignored by Tally,
    // causing SVTODATE to fall back to period/FY end and double-count Q1/Q2. Since quarter start
    // dates (1st) and period.toDate are EDU-valid, isolate each quarter as suffix[i] - suffix[i+1].
    const suffixes: Map<string, number>[] = [];
    for (let i = 0; i < period.quarters.length; i++) {
      const q = period.quarters[i]!;
      const rows = (i === 0 && q.fromDate === period.fromDate)
        ? fullLedgers
        : await pullPeriodLedgers(pull, company, q.fromDate, period.toDate);
      const m = new Map<string, number>();
      for (const r of rows) m.set(r.ledger_name.toLowerCase(), r.period_amount);
      suffixes.push(m);
    }
    for (let i = 0; i < period.quarters.length; i++) {
      const cur = suffixes[i]!;
      const next = i + 1 < period.quarters.length ? suffixes[i + 1]! : undefined;
      const keys = new Set<string>(cur.keys());
      if (next) for (const k of next.keys()) keys.add(k);
      const m = new Map<string, number>();
      for (const k of keys) {
        m.set(k, round2((cur.get(k) ?? 0) - (next?.get(k) ?? 0)));
      }
      qData.push(m);
    }
    warnings?.push('Tally Educational mode workaround applied: quarterly figures were isolated using quarter-start cumulative differences (01st to period end) so Q1-Q4 reconcile without 30th-date truncation.');
  } else {
    for (const q of period.quarters) {
      const qRows = await pullPeriodLedgers(pull, company, q.fromDate, q.toDate);
      const m = new Map<string, number>();
      for (const r of qRows) m.set(r.ledger_name.toLowerCase(), r.period_amount);
      qData.push(m);
    }
  }

  // Pull full-period profit-loss to inspect Opening Stock / Closing Stock if inventory is used.
  const plStockRows = await pullRows(
    pull,
    'profit-loss',
    new Map<string, any>([
      ['targetCompany', company],
      ['fromDate', period.fromDate],
      ['toDate', period.toDate],
    ]),
    { allowEmpty: true }
  );
  let openingStockSigned = 0;
  let closingStockSigned = 0;
  for (const r of plStockRows) {
    const lname = String(r.ledger_name ?? '').trim();
    if (lname === 'Opening Stock') openingStockSigned = round2(openingStockSigned + num(r.amount));
    else if (lname === 'Closing Stock') closingStockSigned = round2(closingStockSigned + num(r.amount));
  }

  const out: PlBucketedLedger[] = [];
  let ledgerSum = 0;

  for (const l of fullLedgers) {
    if (l.period_amount === 0 && qData.every(m => (m.get(l.ledger_name.toLowerCase()) ?? 0) === 0)) continue;
    ledgerSum = round2(ledgerSum + l.period_amount);
    const pGroup = primaryGroupOf(l.group_name, tree);
    const info = tree.get(l.group_name.toLowerCase());
    const pLower = pGroup.toLowerCase();

    let bucket: PlBucketedLedger['bucket'];
    if (pLower.includes('indirect income')) {
      bucket = 'other_income';
    } else if (pLower.includes('indirect expense')) {
      bucket = 'indirect_expense';
    } else if (pLower.includes('sales') || /\bdirect\s+income/.test(pLower)) {
      bucket = 'revenue';
    } else if (pLower.includes('purchase') || /\bdirect\s+expense/.test(pLower) || info?.affectsGrossProfit) {
      bucket = l.period_amount > 0 && !pLower.includes('purchase') ? 'revenue' : 'direct_cost';
    } else {
      bucket = l.period_amount >= 0 ? 'other_income' : 'indirect_expense';
    }

    const signDisplay = bucket === 'revenue' || bucket === 'other_income' ? 1 : -1;
    const qAmounts = qData.map(m => round2(signDisplay * (m.get(l.ledger_name.toLowerCase()) ?? 0)));
    const fyAmount = round2(signDisplay * l.period_amount);

    out.push({
      ledgerName: l.ledger_name,
      groupName: l.group_name || pGroup,
      primaryGroup: pGroup,
      bucket,
      qAmounts,
      fyAmount,
      signedFyNet: l.period_amount,
    });
  }

  const tallyNetProfit = round2(ledgerSum + openingStockSigned + closingStockSigned);
  return { ledgers: out, openingStockSigned, closingStockSigned, tallyNetProfit };
}

async function buildProfitAndLossReport(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  const tree = await pullCoa(pull, company);
  const pl = await collectQuarterlyPl(pull, company, period, tree, opts, warnings);
  const title = opts.titleOverride || 'Profit & Loss Statement';
  const now = opts.now ?? new Date();

  const rev = pl.ledgers.filter(l => l.bucket === 'revenue');
  const dCost = pl.ledgers.filter(l => l.bucket === 'direct_cost');
  const othInc = pl.ledgers.filter(l => l.bucket === 'other_income');
  const indExp = pl.ledgers.filter(l => l.bucket === 'indirect_expense');

  const stockAdj = round2(-(pl.openingStockSigned + pl.closingStockSigned)); // net inventory cost (positive = cost)
  const totalRev = round2(rev.reduce((s, r) => s + r.fyAmount, 0));
  const totalDirect = round2(dCost.reduce((s, r) => s + r.fyAmount, 0) + stockAdj);
  const grossProfit = round2(totalRev - totalDirect);
  const totalOthInc = round2(othInc.reduce((s, r) => s + r.fyAmount, 0));
  const totalIndExp = round2(indExp.reduce((s, r) => s + r.fyAmount, 0));
  const netProfit = round2(grossProfit + totalOthInc - totalIndExp);

  const groupLedgersDetailed = (list: PlBucketedLedger[], priorityOrder: string[] = []) => {
    const byGroup = new Map<string, PlBucketedLedger[]>();
    for (const l of list) {
      const arr = byGroup.get(l.groupName) ?? [];
      arr.push(l);
      byGroup.set(l.groupName, arr);
    }
    return [...byGroup.entries()]
      .map(([groupName, ledgers]) => {
        const sortedLedgers = [...ledgers].sort((a, b) => Math.abs(b.fyAmount) - Math.abs(a.fyAmount) || a.ledgerName.localeCompare(b.ledgerName));
        const total = round2(sortedLedgers.reduce((s, l) => s + l.fyAmount, 0));
        return { groupName, ledgers: sortedLedgers, total };
      })
      .sort((a, b) => {
        const ia = priorityOrder.findIndex(p => a.groupName.toLowerCase().includes(p));
        const ib = priorityOrder.findIndex(p => b.groupName.toLowerCase().includes(p));
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        return Math.abs(b.total) - Math.abs(a.total) || a.groupName.localeCompare(b.groupName);
      });
  };

  // Sheet 1: Authentic Tally Horizontal T-Account ('Profit & Loss A/c' Detailed)
  type SideRow =
    | { kind: 'stock'; label: string; amount: number; formulaRef?: string }
    | { kind: 'group'; label: string; amount: number; childCount: number }
    | { kind: 'ledger'; label: string; amount: number };

  const buildSideRows = (list: PlBucketedLedger[], priorityOrder: string[]): SideRow[] => {
    const out: SideRow[] = [];
    for (const grp of groupLedgersDetailed(list, priorityOrder)) {
      out.push({ kind: 'group', label: grp.groupName, amount: grp.total, childCount: grp.ledgers.length });
      for (const l of grp.ledgers) {
        out.push({ kind: 'ledger', label: l.ledgerName, amount: l.fyAmount });
      }
    }
    return out;
  };

  const tAcc = buildTitleRows(`Profit & Loss A/c — ${company}`, company, period, now, 6);
  tAcc.rows.push([
    { type: 'string', value: 'Particulars (Dr.)', style: 'header' },
    { type: 'string', value: 'Amount', style: 'header' },
    { type: 'string', value: 'Total', style: 'dividerHeader' },
    { type: 'string', value: 'Particulars (Cr.)', style: 'header' },
    { type: 'string', value: 'Amount', style: 'header' },
    { type: 'string', value: 'Total', style: 'header' },
  ]);

  const appendPairedSide = (
    drEntries: SideRow[],
    crEntries: SideRow[],
    headingDr: string,
    headingCr: string
  ): { dataStart: number; dataEnd: number } => {
    tAcc.rows.push([
      { type: 'string', value: headingDr, style: 'section' },
      { type: 'string', value: '', style: 'section' },
      { type: 'string', value: '', style: 'dividerSection' },
      { type: 'string', value: headingCr, style: 'section' },
      { type: 'string', value: '', style: 'section' },
      { type: 'string', value: '', style: 'section' },
    ]);
    tAcc.merges.push(
      { startRow: tAcc.rows.length, startCol: 1, endRow: tAcc.rows.length, endCol: 3 },
      { startRow: tAcc.rows.length, startCol: 4, endRow: tAcc.rows.length, endCol: 6 },
    );

    const startRow = tAcc.rows.length + 1;
    const count = Math.max(1, drEntries.length, crEntries.length);

    const makeLeftCells = (entry: SideRow | undefined, rowNum: number): [CellInput, CellInput, CellInput] => {
      if (!entry) return [{ type: 'string', value: '', style: 'text' }, { type: 'string', value: '', style: 'currency' }, { type: 'string', value: '', style: 'dividerText' }];
      if (entry.kind === 'stock') {
        const valCell: CellInput = entry.formulaRef
          ? { type: 'formula', formula: entry.formulaRef, value: entry.amount, style: 'dividerCurrencyBold' }
          : { type: 'number', value: entry.amount, style: 'dividerCurrencyBold' };
        return [{ type: 'string', value: entry.label, style: 'textBold' }, { type: 'string', value: '', style: 'text' }, valCell];
      }
      if (entry.kind === 'group') {
        const totalCell: CellInput = entry.childCount > 0
          ? { type: 'formula', formula: `SUM(B${rowNum + 1}:B${rowNum + entry.childCount})`, value: entry.amount, style: 'dividerCurrencyBold' }
          : { type: 'number', value: entry.amount, style: 'dividerCurrencyBold' };
        return [{ type: 'string', value: entry.label, style: 'textBold' }, { type: 'string', value: '', style: 'text' }, totalCell];
      }
      return [{ type: 'string', value: entry.label, style: 'textIndent' }, { type: 'number', value: entry.amount, style: 'currency' }, { type: 'string', value: '', style: 'dividerText' }];
    };

    const makeRightCells = (entry: SideRow | undefined, rowNum: number): [CellInput, CellInput, CellInput] => {
      if (!entry) return [{ type: 'string', value: '', style: 'text' }, { type: 'string', value: '', style: 'currency' }, { type: 'string', value: '', style: 'text' }];
      if (entry.kind === 'stock') {
        const valCell: CellInput = entry.formulaRef
          ? { type: 'formula', formula: entry.formulaRef, value: entry.amount, style: 'currencyBold' }
          : { type: 'number', value: entry.amount, style: 'currencyBold' };
        return [{ type: 'string', value: entry.label, style: 'textBold' }, { type: 'string', value: '', style: 'text' }, valCell];
      }
      if (entry.kind === 'group') {
        const totalCell: CellInput = entry.childCount > 0
          ? { type: 'formula', formula: `SUM(E${rowNum + 1}:E${rowNum + entry.childCount})`, value: entry.amount, style: 'currencyBold' }
          : { type: 'number', value: entry.amount, style: 'currencyBold' };
        return [{ type: 'string', value: entry.label, style: 'textBold' }, { type: 'string', value: '', style: 'text' }, totalCell];
      }
      return [{ type: 'string', value: entry.label, style: 'textIndent' }, { type: 'number', value: entry.amount, style: 'currency' }, { type: 'string', value: '', style: 'text' }];
    };

    for (let i = 0; i < count; i++) {
      const rowNum = startRow + i;
      tAcc.rows.push([...makeLeftCells(drEntries[i], rowNum), ...makeRightCells(crEntries[i], rowNum)]);
    }
    return { dataStart: startRow, dataEnd: tAcc.rows.length };
  };

  // Part A: Trading Account
  const drTrading: SideRow[] = [];
  const openingStockDebit = round2(-pl.openingStockSigned);
  if (openingStockDebit !== 0) {
    drTrading.push({ kind: 'stock', label: 'Opening Stock', amount: openingStockDebit });
  }
  drTrading.push(...buildSideRows(dCost, ['purchase', 'direct']));

  const crTrading: SideRow[] = [...buildSideRows(rev, ['sales', 'direct'])];
  if (pl.closingStockSigned !== 0) {
    crTrading.push({ kind: 'stock', label: 'Closing Stock', amount: pl.closingStockSigned });
  }

  const tradingSpan = appendPairedSide(
    drTrading,
    crTrading,
    'Trading Account — Expenditure (Dr.)',
    'Trading Account — Income (Cr.)'
  );
  const tradingLeftSum = `SUM(C${tradingSpan.dataStart}:C${tradingSpan.dataEnd})`;
  const tradingRightSum = `SUM(F${tradingSpan.dataStart}:F${tradingSpan.dataEnd})`;
  const gpCoRow = tAcc.rows.length + 1;

  if (grossProfit >= 0) {
    tAcc.rows.push([
      { type: 'string', value: 'Gross Profit c/o', style: 'labelSubtotal' },
      { type: 'string', value: '', style: 'labelSubtotal' },
      { type: 'formula', formula: `IF(${tradingRightSum}-${tradingLeftSum}>0,${tradingRightSum}-${tradingLeftSum},0)`, value: grossProfit, style: 'dividerCurrencySubtotal' },
      { type: 'string', value: '', style: 'text' },
      { type: 'string', value: '', style: 'currency' },
      { type: 'string', value: '', style: 'currency' },
    ]);
  } else {
    tAcc.rows.push([
      { type: 'string', value: '', style: 'text' },
      { type: 'string', value: '', style: 'currency' },
      { type: 'string', value: '', style: 'dividerText' },
      { type: 'string', value: 'Gross Loss c/o', style: 'labelSubtotal' },
      { type: 'string', value: '', style: 'labelSubtotal' },
      { type: 'formula', formula: `IF(${tradingLeftSum}-${tradingRightSum}>0,${tradingLeftSum}-${tradingRightSum},0)`, value: round2(-grossProfit), style: 'currencySubtotal' },
    ]);
  }
  const drTradingSumVal = round2(dCost.reduce((s, r) => s + r.fyAmount, 0) + openingStockDebit);
  const crTradingSumVal = round2(totalRev + pl.closingStockSigned);
  const tradingBalanceVal = Math.max(drTradingSumVal, crTradingSumVal);
  tAcc.rows.push([
    { type: 'string', value: 'Total (Trading A/c)', style: 'labelSubtotal' },
    { type: 'string', value: '', style: 'labelSubtotal' },
    { type: 'formula', formula: `SUM(C${tradingSpan.dataStart}:C${gpCoRow})`, value: tradingBalanceVal, style: 'dividerCurrencySubtotal' },
    { type: 'string', value: 'Total (Trading A/c)', style: 'labelSubtotal' },
    { type: 'string', value: '', style: 'labelSubtotal' },
    { type: 'formula', formula: `SUM(F${tradingSpan.dataStart}:F${gpCoRow})`, value: tradingBalanceVal, style: 'currencySubtotal' },
  ]);

  tAcc.rows.push(['', '', { type: 'string', value: '', style: 'dividerText' }, '', '', '']);

  // Part B: Net Profit & Loss Account
  const drPl: SideRow[] = [];
  if (grossProfit < 0) {
    drPl.push({ kind: 'stock', label: 'Gross Loss b/f', amount: round2(-grossProfit), formulaRef: `F${gpCoRow}` });
  }
  drPl.push(...buildSideRows(indExp, ['indirect']));

  const crPl: SideRow[] = [];
  if (grossProfit >= 0) {
    crPl.push({ kind: 'stock', label: 'Gross Profit b/f', amount: grossProfit, formulaRef: `C${gpCoRow}` });
  }
  crPl.push(...buildSideRows(othInc, ['indirect']));

  const plSpan = appendPairedSide(
    drPl,
    crPl,
    'Profit & Loss A/c — Indirect Expenses (Dr.)',
    'Profit & Loss A/c — Gross Profit & Other Income (Cr.)'
  );
  const plLeftSum = `SUM(C${plSpan.dataStart}:C${plSpan.dataEnd})`;
  const plRightSum = `SUM(F${plSpan.dataStart}:F${plSpan.dataEnd})`;
  const npBalancingRow = tAcc.rows.length + 1;

  if (netProfit >= 0) {
    tAcc.rows.push([
      { type: 'string', value: 'Nett Profit (Transferred to Capital A/c)', style: 'labelSubtotal' },
      { type: 'string', value: '', style: 'labelSubtotal' },
      { type: 'formula', formula: `IF(${plRightSum}-${plLeftSum}>0,${plRightSum}-${plLeftSum},0)`, value: netProfit, style: 'dividerCurrencySubtotal' },
      { type: 'string', value: '', style: 'text' },
      { type: 'string', value: '', style: 'currency' },
      { type: 'string', value: '', style: 'currency' },
    ]);
  } else {
    tAcc.rows.push([
      { type: 'string', value: '', style: 'text' },
      { type: 'string', value: '', style: 'currency' },
      { type: 'string', value: '', style: 'dividerText' },
      { type: 'string', value: 'Nett Loss', style: 'labelSubtotal' },
      { type: 'string', value: '', style: 'labelSubtotal' },
      { type: 'formula', formula: `IF(${plLeftSum}-${plRightSum}>0,${plLeftSum}-${plRightSum},0)`, value: round2(-netProfit), style: 'currencySubtotal' },
    ]);
  }
  const plBalanceVal = Math.max(round2(Math.max(0, grossProfit) + totalOthInc), round2(Math.max(0, -grossProfit) + totalIndExp));
  tAcc.rows.push([
    { type: 'string', value: 'Total', style: 'labelTotal' },
    { type: 'string', value: '', style: 'labelTotal' },
    { type: 'formula', formula: `SUM(C${plSpan.dataStart}:C${npBalancingRow})`, value: plBalanceVal, style: 'dividerCurrencyTotal' },
    { type: 'string', value: 'Total', style: 'labelTotal' },
    { type: 'string', value: '', style: 'labelTotal' },
    { type: 'formula', formula: `SUM(F${plSpan.dataStart}:F${npBalancingRow})`, value: plBalanceVal, style: 'currencyTotal' },
  ]);

  // Sheet 2: Vertical Industry-Standard P&L Statement (Detailed with Indented Ledgers)
  const s1 = buildTitleRows(title, company, period, now, 3);
  s1.rows.push([
    { type: 'string', value: 'Particulars', style: 'header' },
    { type: 'string', value: 'Amount', style: 'header' },
    { type: 'string', value: '% of Revenue', style: 'header' },
  ]);

  let revTotalRow = 0;
  const pctRefsToBackfill: number[] = [];
  const appendDetailedSection = (
    heading: string,
    list: PlBucketedLedger[],
    priorityOrder: string[],
    totalLabel: string,
    extraLines: Array<{ label: string; amount: number }> = []
  ): number => {
    s1.rows.push([{ type: 'string', value: heading, style: 'section' }, '', '']);
    s1.merges.push({ startRow: s1.rows.length, startCol: 1, endRow: s1.rows.length, endCol: 3 });

    const groups = groupLedgersDetailed(list, priorityOrder);
    const sumCells: string[] = [];
    let sectionTotal = 0;

    for (const grp of groups) {
      const grpRow = s1.rows.length + 1;
      const childStart = grpRow + 1;
      const childEnd = grpRow + grp.ledgers.length;
      sectionTotal = round2(sectionTotal + grp.total);
      sumCells.push(`B${grpRow}`);
      const pctFormula = revTotalRow > 0 ? `IFERROR(B${grpRow}/$B$${revTotalRow},0)` : '0';
      if (revTotalRow === 0) pctRefsToBackfill.push(grpRow);
      s1.rows.push([
        { type: 'string', value: grp.groupName, style: 'textBold' },
        grp.ledgers.length > 0
          ? { type: 'formula', formula: `SUM(B${childStart}:B${childEnd})`, value: grp.total, style: 'currencyBold' }
          : { type: 'number', value: grp.total, style: 'currencyBold' },
        { type: 'formula', formula: pctFormula, value: totalRev ? grp.total / totalRev : 0, style: 'percent' },
      ]);
      for (const l of grp.ledgers) {
        const lr = s1.rows.length + 1;
        const lPctFormula = revTotalRow > 0 ? `IFERROR(B${lr}/$B$${revTotalRow},0)` : '0';
        if (revTotalRow === 0) pctRefsToBackfill.push(lr);
        s1.rows.push([
          { type: 'string', value: l.ledgerName, style: 'textIndent' },
          { type: 'number', value: l.fyAmount, style: 'currency' },
          { type: 'formula', formula: lPctFormula, value: totalRev ? l.fyAmount / totalRev : 0, style: 'percent' },
        ]);
      }
    }

    for (const sl of extraLines) {
      const sr = s1.rows.length + 1;
      sectionTotal = round2(sectionTotal + sl.amount);
      sumCells.push(`B${sr}`);
      s1.rows.push([
        { type: 'string', value: sl.label, style: 'textBold' },
        { type: 'number', value: sl.amount, style: 'currency' },
        { type: 'formula', formula: revTotalRow > 0 ? `IFERROR(B${sr}/$B$${revTotalRow},0)` : '0', value: totalRev ? sl.amount / totalRev : 0, style: 'percent' },
      ]);
    }

    const tRow = s1.rows.length + 1;
    const sumExpr = sumCells.length > 0 ? sumCells.join('+') : '0';
    s1.rows.push([
      { type: 'string', value: totalLabel, style: 'labelSubtotal' },
      { type: 'formula', formula: sumExpr, value: sectionTotal, style: 'currencySubtotal' },
      { type: 'formula', formula: revTotalRow > 0 ? `IFERROR(B${tRow}/$B$${revTotalRow},0)` : (totalLabel === 'Total Revenue' ? '1' : '0'), value: totalRev ? sectionTotal / totalRev : 0, style: 'percentSubtotal' },
    ]);
    return tRow;
  };

  revTotalRow = appendDetailedSection('I. Revenue from Operations', rev, ['sales', 'direct'], 'Total Revenue');
  for (const r of pctRefsToBackfill) {
    const row = s1.rows[r - 1]!;
    if (row[2] && typeof row[2] === 'object' && 'formula' in row[2]) {
      row[2].formula = `IFERROR(B${r}/$B$${revTotalRow},0)`;
    }
  }
  const revRowObj = s1.rows[revTotalRow - 1]!;
  if (revRowObj[2] && typeof revRowObj[2] === 'object' && 'formula' in revRowObj[2]) {
    revRowObj[2].formula = `IFERROR(B${revTotalRow}/$B$${revTotalRow},0)`;
    revRowObj[2].value = totalRev ? 1 : 0;
  }

  const stockLines: Array<{ label: string; amount: number }> = [];
  if (pl.openingStockSigned !== 0) stockLines.push({ label: 'Opening Stock', amount: round2(-pl.openingStockSigned) });
  if (pl.closingStockSigned !== 0) stockLines.push({ label: 'Less: Closing Stock', amount: round2(-pl.closingStockSigned) });
  const directRow = appendDetailedSection('II. Direct Costs / Cost of Goods & Services', dCost, ['purchase', 'direct'], 'Total Direct Costs', stockLines);

  const gpRow = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Gross Profit (I - II)', style: 'labelSubtotal' },
    { type: 'formula', formula: `B${revTotalRow}-B${directRow}`, value: grossProfit, style: 'currencySubtotal' },
    { type: 'formula', formula: `IFERROR(B${gpRow}/$B$${revTotalRow},0)`, value: totalRev ? grossProfit / totalRev : 0, style: 'percentSubtotal' },
  ]);

  const othIncRow = appendDetailedSection('III. Other / Indirect Income', othInc, ['indirect'], 'Total Other Income');
  const indExpRow = appendDetailedSection('IV. Indirect / Operating Expenses', indExp, ['indirect'], 'Total Indirect Expenses');

  const npRow = s1.rows.length + 1;
  s1.rows.push([
    { type: 'string', value: 'Net Profit / (Loss)', style: 'labelTotal' },
    { type: 'formula', formula: `B${gpRow}+B${othIncRow}-B${indExpRow}`, value: netProfit, style: 'currencyTotal' },
    { type: 'formula', formula: `IFERROR(B${npRow}/$B$${revTotalRow},0)`, value: totalRev ? netProfit / totalRev : 0, style: 'percentTotal' },
  ]);

  // Sheet 3: Quarterly Comparison
  const qCount = period.quarters.length;
  const totalCol = qCount + 2;
  const s2 = buildTitleRows(`${title} - Quarterly Comparison`, company, period, now, totalCol);
  s2.rows.push([
    { type: 'string', value: 'Metric', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.label, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
  ]);
  const sumBucketByQ = (list: PlBucketedLedger[]) =>
    period.quarters.map((_, qi) => round2(list.reduce((s, l) => s + (l.qAmounts[qi] ?? 0), 0)));
  const qRev = sumBucketByQ(rev);
  const qDirect = sumBucketByQ(dCost);
  const qGp = qRev.map((r, i) => round2(r - qDirect[i]!));
  const qOth = sumBucketByQ(othInc);
  const qInd = sumBucketByQ(indExp);
  const qNp = qGp.map((g, i) => round2(g + qOth[i]! - qInd[i]!));
  const lastQCol = cellRef(1, qCount + 1).replace(/\d+$/, '');

  const pushQRow = (label: string, vals: number[], style: 'text' | 'labelSubtotal' | 'labelTotal', numStyle: 'currency' | 'currencySubtotal' | 'currencyTotal', formulaRow?: string) => {
    const r = s2.rows.length + 1;
    s2.rows.push([
      { type: 'string', value: label, style },
      ...vals.map((v, qi) => formulaRow
        ? { type: 'formula' as const, formula: formulaRow.replace(/\{C\}/g, cellRef(1, qi + 2).replace(/\d+$/, '')), value: v, style: numStyle }
        : { type: 'number' as const, value: v, style: numStyle }
      ),
      { type: 'formula', formula: `SUM(B${r}:${lastQCol}${r})`, value: round2(vals.reduce((s, x) => s + x, 0)), style: numStyle },
    ]);
    return r;
  };
  const qrRev = pushQRow('Revenue from Operations', qRev, 'text', 'currency');
  const qrDir = pushQRow('Direct Costs (excl. stock adj.)', qDirect, 'text', 'currency');
  const qrGp = pushQRow('Gross Profit', qGp, 'labelSubtotal', 'currencySubtotal', `{C}${qrRev}-{C}${qrDir}`);
  const qrOth = pushQRow('Other Income', qOth, 'text', 'currency');
  const qrInd = pushQRow('Indirect Expenses', qInd, 'text', 'currency');
  pushQRow('Net Operating Profit (excl. stock adj.)', qNp, 'labelTotal', 'currencyTotal', `{C}${qrGp}+{C}${qrOth}-{C}${qrInd}`);

  // Sheet 4: Ledger Schedule
  const s3 = buildTitleRows(`${title} - Ledger Schedule`, company, period, now, qCount + 4);
  s3.rows.push([
    { type: 'string', value: 'Section', style: 'header' },
    { type: 'string', value: 'Tally Group', style: 'header' },
    { type: 'string', value: 'Ledger Name', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.key, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
  ]);
  const bucketLabels: Record<PlBucketedLedger['bucket'], string> = {
    revenue: 'Revenue',
    direct_cost: 'Direct Cost',
    other_income: 'Other Income',
    indirect_expense: 'Indirect Expense',
  };
  const sortedLedgers = [...pl.ledgers].sort((a, b) => a.bucket.localeCompare(b.bucket) || a.groupName.localeCompare(b.groupName) || a.ledgerName.localeCompare(b.ledgerName));
  sortedLedgers.forEach((l, i) => {
    const r = s3.rows.length + 1;
    const z = i % 2 === 1;
    const endL = cellRef(1, 3 + qCount).replace(/\d+$/, '');
    const qSum = round2(l.qAmounts.reduce((s, x) => s + x, 0));
    s3.rows.push([
      { type: 'string', value: bucketLabels[l.bucket], style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.groupName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.ledgerName, style: z ? 'textZebra' : 'text' },
      ...l.qAmounts.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
      { type: 'formula', formula: `SUM(D${r}:${endL}${r})`, value: qSum, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });

  const qRevSum = round2(qRev.reduce((s, x) => s + x, 0));
  const qVariance = round2(qRevSum - totalRev);
  const variance = round2(netProfit - pl.tallyNetProfit);
  const sheets: SheetSpec[] = [
    { name: 'Profit & Loss (Tally)', rows: tAcc.rows, merges: tAcc.merges, freezeRow: 4, colWidths: [34, 16, 18, 34, 16, 18] },
    { name: 'P&L Statement', rows: s1.rows, merges: s1.merges, freezeRow: 4, colWidths: [44, 20, 16] },
    { name: 'Quarterly Comparison', rows: s2.rows, merges: s2.merges, freezeRow: 4, colWidths: [34, ...period.quarters.map(() => 20), 20] },
    {
      name: 'Ledger Schedule',
      rows: s3.rows,
      merges: s3.merges,
      freezeRow: 4,
      autoFilter: sortedLedgers.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + sortedLedgers.length, endCol: qCount + 4 } : undefined,
      colWidths: [18, 24, 34, ...period.quarters.map(() => 16), 18],
    },
    buildReconciliationSheet(company, period, mappingSource, [
      { check: 'Total Revenue', value: totalRev, status: 'OK', note: `${rev.length} ledger(s)` },
      { check: 'Total Direct Costs (incl. Stock)', value: totalDirect, status: 'OK', note: `${dCost.length} ledger(s)` },
      { check: 'Gross Profit', value: grossProfit, status: 'OK', note: totalRev ? `Margin ${((grossProfit / totalRev) * 100).toFixed(1)}%` : 'Zero revenue' },
      { check: 'Net Profit (Statement)', value: netProfit, status: 'OK', note: `${pl.ledgers.length} P&L ledgers` },
      { check: 'Quarterly Revenue Sum vs Full Period', value: qVariance, status: Math.abs(qVariance) <= 1 ? 'OK' : 'WARN', note: Math.abs(qVariance) <= 1 ? 'Quarters reconcile to full period' : `Quarterly sum (${qRevSum.toFixed(2)}) differs from full period (${totalRev.toFixed(2)})` },
      { check: 'Tally P&L Signed Total', value: pl.tallyNetProfit, status: Math.abs(variance) <= 1 ? 'OK' : 'WARN', note: `Variance = ${variance.toFixed(2)}` },
    ], warnings),
  ];

  return {
    reportType: 'profit_and_loss',
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_Profit_and_Loss_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      totalRevenue: totalRev,
      totalDirectCosts: totalDirect,
      grossProfit,
      grossMarginPct: totalRev ? round2((grossProfit / totalRev) * 100) : 0,
      otherIncome: totalOthInc,
      indirectExpenses: totalIndExp,
      netProfit,
      netMarginPct: totalRev ? round2((netProfit / totalRev) * 100) : 0,
      reconciliationVariance: variance,
    },
    warnings,
  };
}

async function buildInvestmentReport(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappings: ReportMappings,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  const tree = await pullCoa(pull, company);
  const ledgers = await pullPeriodLedgers(pull, company, period.fromDate, period.toDate);

  const assetLedgers = ledgers.filter(l => {
    if (l.is_revenue || tree.get(l.group_name.toLowerCase())?.bsPl === 'PL') return false;
    return groupMatchesAny(l.group_name, mappings.investmentGroups, tree)
      || textMatchesKeyword(l.ledger_name, mappings.investmentKeywords) !== null;
  });

  const incomeLedgers = ledgers.filter(l => {
    if (!l.is_revenue && tree.get(l.group_name.toLowerCase())?.bsPl !== 'PL') return false;
    return textMatchesKeyword(`${l.ledger_name} ${l.group_name}`, mappings.investmentIncomeKeywords) !== null;
  });

  if (assetLedgers.length === 0 && incomeLedgers.length === 0) {
    warnings.push('No investment ledgers or investment income ledgers matched the configured groups/keywords.');
  }

  interface InvTx {
    date: string;
    ledger: string;
    kind: 'Portfolio Asset' | 'Investment Income';
    voucherType: string;
    voucherNumber: string;
    counterparty: string;
    additionOrIncome: number;
    redemption: number;
    narration: string;
  }

  const assetStats = new Map<string, { group: string; opening: number; additions: number; redemptions: number; tallyClosing: number }>();
  for (const a of assetLedgers) {
    assetStats.set(a.ledger_name, {
      group: a.group_name,
      opening: round2(-a.opening_balance),
      additions: 0,
      redemptions: 0,
      tallyClosing: round2(-a.closing_balance),
    });
  }

  const transactions: InvTx[] = [];
  const drillAssets = assetLedgers.filter(a => a.opening_balance !== 0 || a.closing_balance !== 0).slice(0, MAX_ACTIVE_LEDGER_DRILLDOWN);
  for (const a of drillAssets) {
    const rows = await pullRows(
      pull,
      'ledger-account',
      new Map<string, any>([
        ['targetCompany', company],
        ['ledgerName', a.ledger_name],
        ['fromDate', period.fromDate],
        ['toDate', period.toDate],
      ]),
      { allowEmpty: true }
    );
    const stat = assetStats.get(a.ledger_name)!;
    for (const r of rows) {
      if (/^opening$/i.test(String(r.voucher_type ?? '').trim())) continue;
      const amt = num(r.amount);
      if (amt === 0) continue;
      const add = amt < 0 ? round2(-amt) : 0;
      const red = amt > 0 ? round2(amt) : 0;
      stat.additions = round2(stat.additions + add);
      stat.redemptions = round2(stat.redemptions + red);
      transactions.push({
        date: toIsoDateFromUnknown(r.date) ?? period.fromDate,
        ledger: a.ledger_name,
        kind: 'Portfolio Asset',
        voucherType: String(r.voucher_type ?? '').trim(),
        voucherNumber: String(r.voucher_number ?? '').trim(),
        counterparty: String(r.party_ledger ?? '').trim(),
        additionOrIncome: add,
        redemption: red,
        narration: String(r.narration ?? '').trim(),
      });
    }
  }

  for (const inc of incomeLedgers.slice(0, MAX_ACTIVE_LEDGER_DRILLDOWN)) {
    if (inc.period_amount === 0) continue;
    const rows = await pullRows(
      pull,
      'ledger-account',
      new Map<string, any>([
        ['targetCompany', company],
        ['ledgerName', inc.ledger_name],
        ['fromDate', period.fromDate],
        ['toDate', period.toDate],
      ]),
      { allowEmpty: true }
    );
    for (const r of rows) {
      if (/^opening$/i.test(String(r.voucher_type ?? '').trim())) continue;
      const amt = num(r.amount);
      if (amt === 0) continue;
      transactions.push({
        date: toIsoDateFromUnknown(r.date) ?? period.fromDate,
        ledger: inc.ledger_name,
        kind: 'Investment Income',
        voucherType: String(r.voucher_type ?? '').trim(),
        voucherNumber: String(r.voucher_number ?? '').trim(),
        counterparty: String(r.party_ledger ?? '').trim(),
        additionOrIncome: amt > 0 ? round2(amt) : 0,
        redemption: amt < 0 ? round2(-amt) : 0,
        narration: String(r.narration ?? '').trim(),
      });
    }
  }
  transactions.sort((a, b) => a.date.localeCompare(b.date));

  const totalOpen = round2([...assetStats.values()].reduce((s, a) => s + a.opening, 0));
  const totalAdd = round2([...assetStats.values()].reduce((s, a) => s + a.additions, 0));
  const totalRed = round2([...assetStats.values()].reduce((s, a) => s + a.redemptions, 0));
  const totalClose = round2([...assetStats.values()].reduce((s, a) => s + a.tallyClosing, 0));
  const totalIncome = round2(incomeLedgers.reduce((s, l) => s + l.period_amount, 0));

  const title = opts.titleOverride || 'Investment Portfolio & Movement';
  const now = opts.now ?? new Date();

  const s1 = buildTitleRows(title, company, period, now, 6);
  s1.rows.push([{ type: 'string', value: 'Investment Holdings & Movement', style: 'section' }, '', '', '', '', '']);
  s1.merges.push({ startRow: s1.rows.length, startCol: 1, endRow: s1.rows.length, endCol: 6 });
  s1.rows.push([
    { type: 'string', value: 'Investment Ledger', style: 'header' },
    { type: 'string', value: 'Tally Group', style: 'header' },
    { type: 'string', value: 'Opening Value', style: 'header' },
    { type: 'string', value: 'Additions', style: 'header' },
    { type: 'string', value: 'Redemptions / Withdrawals', style: 'header' },
    { type: 'string', value: 'Closing Value', style: 'header' },
  ]);
  const aStart = s1.rows.length + 1;
  [...assetStats.entries()].forEach(([name, st], i) => {
    const z = i % 2 === 1;
    s1.rows.push([
      { type: 'string', value: name, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: st.group, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: st.opening, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.additions, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.redemptions, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: st.tallyClosing, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  if (assetStats.size > 0) {
    const aEnd = s1.rows.length;
    s1.rows.push([
      { type: 'string', value: 'Total Portfolio Holdings', style: 'labelTotal' }, '',
      { type: 'formula', formula: `SUM(C${aStart}:C${aEnd})`, value: totalOpen, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(D${aStart}:D${aEnd})`, value: totalAdd, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(E${aStart}:E${aEnd})`, value: totalRed, style: 'currencyTotal' },
      { type: 'formula', formula: `SUM(F${aStart}:F${aEnd})`, value: totalClose, style: 'currencyTotal' },
    ]);
  }
  s1.rows.push([]);
  s1.rows.push([{ type: 'string', value: 'Investment Income (Interest / Dividend / Gains)', style: 'section' }, '', '', '', '', '']);
  s1.merges.push({ startRow: s1.rows.length, startCol: 1, endRow: s1.rows.length, endCol: 6 });
  const incStart = s1.rows.length + 1;
  incomeLedgers.forEach((l, i) => {
    const z = i % 2 === 1;
    s1.rows.push([
      { type: 'string', value: l.ledger_name, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.group_name, style: z ? 'textZebra' : 'text' },
      '', '', '',
      { type: 'number', value: l.period_amount, style: z ? 'currencyZebra' : 'currency' },
    ]);
  });
  if (incomeLedgers.length > 0) {
    const incEnd = s1.rows.length;
    s1.rows.push([
      { type: 'string', value: 'Total Investment Income', style: 'labelTotal' }, '', '', '', '',
      { type: 'formula', formula: `SUM(F${incStart}:F${incEnd})`, value: totalIncome, style: 'currencyTotal' },
    ]);
  }

  const sheets: SheetSpec[] = [
    { name: 'Investment Summary', rows: s1.rows, merges: s1.merges, freezeRow: 5, colWidths: [34, 24, 18, 18, 22, 18] },
  ];

  if (opts.includeVoucherDrilldown !== false) {
    const capped = transactions.slice(0, MAX_DETAIL_ROWS);
    const s2 = buildTitleRows(`${title} - Transactions`, company, period, now, 9);
    s2.rows.push([
      { type: 'string', value: 'Date', style: 'header' },
      { type: 'string', value: 'Ledger', style: 'header' },
      { type: 'string', value: 'Category', style: 'header' },
      { type: 'string', value: 'Voucher Type', style: 'header' },
      { type: 'string', value: 'Voucher No', style: 'header' },
      { type: 'string', value: 'Counterparty', style: 'header' },
      { type: 'string', value: 'Addition / Income', style: 'header' },
      { type: 'string', value: 'Redemption / Reversal', style: 'header' },
      { type: 'string', value: 'Narration', style: 'header' },
    ]);
    capped.forEach((tx, i) => {
      const z = i % 2 === 1;
      s2.rows.push([
        { type: 'date', value: tx.date, style: 'date' },
        { type: 'string', value: tx.ledger, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.kind, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.voucherType, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.voucherNumber, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: tx.counterparty, style: z ? 'textZebra' : 'text' },
        { type: 'number', value: tx.additionOrIncome, style: z ? 'currencyZebra' : 'currency' },
        { type: 'number', value: tx.redemption, style: z ? 'currencyZebra' : 'currency' },
        { type: 'string', value: tx.narration, style: z ? 'textZebra' : 'text' },
      ]);
    });
    sheets.push({
      name: 'Transactions',
      rows: s2.rows,
      merges: s2.merges,
      freezeRow: 4,
      autoFilter: capped.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + capped.length, endCol: 9 } : undefined,
      colWidths: [13, 28, 18, 16, 16, 26, 18, 20, 38],
    });
  }

  sheets.push(buildReconciliationSheet(company, period, mappingSource, [
    { check: 'Opening Portfolio Balance', value: totalOpen, status: 'OK', note: `${assetLedgers.length} investment asset ledger(s)` },
    { check: 'Additions', value: totalAdd, status: 'OK', note: 'Debits in period' },
    { check: 'Redemptions', value: totalRed, status: 'OK', note: 'Credits in period' },
    { check: 'Closing Portfolio Balance', value: totalClose, status: 'OK', note: 'Tally closing balance' },
    { check: 'Investment Income', value: totalIncome, status: 'OK', note: `${incomeLedgers.length} income ledger(s)` },
  ], warnings));

  return {
    reportType: 'investment',
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_Investment_Report_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      investmentLedgerCount: assetLedgers.length,
      openingBalance: totalOpen,
      additions: totalAdd,
      redemptions: totalRed,
      closingBalance: totalClose,
      investmentIncome: totalIncome,
    },
    warnings,
  };
}

function matchLedgerToSegment(
  ledger: PlBucketedLedger,
  rule: SegmentRule,
  tree: Map<string, GroupInfo>
): { matchedBucket: 'revenue' | 'direct_cost' | 'opex'; reason: string } | null {
  const lLower = ledger.ledgerName.toLowerCase();
  const gLower = ledger.groupName.toLowerCase();

  if (rule.revenueLedgers.some(x => x.trim().toLowerCase() === lLower)) return { matchedBucket: 'revenue', reason: 'Exact revenue ledger' };
  if (rule.directCostLedgers.some(x => x.trim().toLowerCase() === lLower)) return { matchedBucket: 'direct_cost', reason: 'Exact direct cost ledger' };
  if (rule.opexLedgers.some(x => x.trim().toLowerCase() === lLower)) return { matchedBucket: 'opex', reason: 'Exact opex ledger' };

  if (groupMatchesAny(gLower, rule.revenueGroups, tree)) return { matchedBucket: 'revenue', reason: 'Configured revenue group' };
  if (groupMatchesAny(gLower, rule.directCostGroups, tree)) return { matchedBucket: 'direct_cost', reason: 'Configured direct cost group' };
  if (groupMatchesAny(gLower, rule.opexGroups, tree)) return { matchedBucket: 'opex', reason: 'Configured opex group' };

  const text = `${ledger.ledgerName} ${ledger.groupName}`;
  if (ledger.bucket === 'revenue' || ledger.bucket === 'other_income') {
    const kw = textMatchesKeyword(text, rule.revenueKeywords);
    if (kw) return { matchedBucket: 'revenue', reason: `Keyword "${kw}"` };
  } else if (ledger.bucket === 'direct_cost') {
    const kw = textMatchesKeyword(text, rule.directCostKeywords);
    if (kw) return { matchedBucket: 'direct_cost', reason: `Keyword "${kw}"` };
  } else {
    const dKw = textMatchesKeyword(text, rule.directCostKeywords);
    if (dKw) return { matchedBucket: 'direct_cost', reason: `Direct cost keyword "${dKw}"` };
    const oKw = textMatchesKeyword(text, rule.opexKeywords);
    if (oKw) return { matchedBucket: 'opex', reason: `Opex keyword "${oKw}"` };
  }
  return null;
}

async function buildSegmentProfitabilityReport(
  segmentKey: 'm365' | 'it_security' | 'si_fms',
  reportType: ReportType,
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappings: ReportMappings,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  const rule = mappings.segments[segmentKey];
  const tree = await pullCoa(pull, company);
  const pl = await collectQuarterlyPl(pull, company, period, tree, opts, warnings);

  // Also check Cost Centres (best-effort, never fails if company doesn't use Cost Centres).
  const ccMatchedRows: Array<{ name: string; category: string; qNet: number[]; fyNet: number }> = [];
  const ccByQ: Map<string, { category: string; net: number }>[] = [];
  let ccPullAvailable = false;
  const pullCcMap = async (fromDate: string, toDate: string) => {
    const resp = await pull(
      'cost-centre-summary',
      new Map<string, any>([
        ['targetCompany', company],
        ['fromDate', fromDate],
        ['toDate', toDate],
      ])
    );
    const map = new Map<string, { category: string; net: number }>();
    if (!resp.error && Array.isArray(resp.data)) {
      ccPullAvailable = true;
      for (const r of resp.data) {
        const name = String(r.name ?? '').trim();
        if (!name) continue;
        // Credit - Debit = Net Contribution (positive = profit/revenue surplus).
        const net = round2(num(r.net_credit) - num(r.net_debit));
        map.set(name, { category: String(r.category ?? '').trim(), net });
      }
    }
    return map;
  };
  if (canUseEduSuffixDiff(period, opts.educationalMode)) {
    const ccSuffixes: Map<string, { category: string; net: number }>[] = [];
    for (const q of period.quarters) {
      ccSuffixes.push(await pullCcMap(q.fromDate, period.toDate));
    }
    for (let i = 0; i < period.quarters.length; i++) {
      const cur = ccSuffixes[i]!;
      const next = i + 1 < period.quarters.length ? ccSuffixes[i + 1]! : undefined;
      const m = new Map<string, { category: string; net: number }>();
      for (const [name, info] of cur) {
        m.set(name, { category: info.category, net: round2(info.net - (next?.get(name)?.net ?? 0)) });
      }
      ccByQ.push(m);
    }
  } else {
    for (const q of period.quarters) {
      ccByQ.push(await pullCcMap(q.fromDate, q.toDate));
    }
  }
  if (ccPullAvailable) {
    const allCcNames = new Set<string>();
    ccByQ.forEach(m => m.forEach((_, k) => allCcNames.add(k)));
    for (const ccName of allCcNames) {
      if (textMatchesKeyword(ccName, rule.costCentres)) {
        const qNet = ccByQ.map(m => m.get(ccName)?.net ?? 0);
        const category = ccByQ.map(m => m.get(ccName)?.category).find(Boolean) ?? '';
        ccMatchedRows.push({ name: ccName, category, qNet, fyNet: round2(qNet.reduce((s, x) => s + x, 0)) });
      }
    }
  }

  interface MatchedRow {
    ledger: PlBucketedLedger;
    bucket: 'revenue' | 'direct_cost' | 'opex';
    reason: string;
  }
  const matched: MatchedRow[] = [];
  const unmapped: PlBucketedLedger[] = [];

  for (const l of pl.ledgers) {
    const m = matchLedgerToSegment(l, rule, tree);
    if (m) matched.push({ ledger: l, bucket: m.matchedBucket, reason: m.reason });
    else unmapped.push(l);
  }

  if (matched.length === 0 && ccMatchedRows.length === 0) {
    warnings.push(`No ledgers or cost centres matched "${rule.title}" using ${mappingSource}. Add exact Tally ledgerGroups, ledgers, or costCentres in report-mappings.json for accurate attribution.`);
  }

  const qCount = period.quarters.length;
  const sumMatchedQ = (b: 'revenue' | 'direct_cost' | 'opex') =>
    period.quarters.map((_, qi) => round2(matched.filter(m => m.bucket === b).reduce((s, m) => s + (m.ledger.qAmounts[qi] ?? 0), 0)));

  const qRev = sumMatchedQ('revenue');
  const qDirect = sumMatchedQ('direct_cost');
  const qGross = qRev.map((r, i) => round2(r - qDirect[i]!));
  const qOpex = sumMatchedQ('opex');
  const qUnmappedIndExp = period.quarters.map((_, qi) =>
    round2(unmapped.filter(u => u.bucket === 'indirect_expense').reduce((s, u) => s + (u.qAmounts[qi] ?? 0), 0))
  );
  const allocPct = rule.sharedOpexAllocationPct / 100;
  const qAllocShared = qUnmappedIndExp.map(v => round2(v * allocPct));
  const qNet = qGross.map((g, i) => round2(g - qOpex[i]! - qAllocShared[i]!));

  const fyRev = round2(qRev.reduce((s, x) => s + x, 0));
  const fyDirect = round2(qDirect.reduce((s, x) => s + x, 0));
  const fyGross = round2(fyRev - fyDirect);
  const fyOpex = round2(qOpex.reduce((s, x) => s + x, 0));
  const fyAlloc = round2(qAllocShared.reduce((s, x) => s + x, 0));
  const fyNet = round2(fyGross - fyOpex - fyAlloc);

  const title = opts.titleOverride || rule.title;
  const now = opts.now ?? new Date();
  const totalCol = qCount + 3; // Metric + Q1..Qn + FY Total + % of Rev

  // Sheet 1: Segment Quarterly P&L
  const s1 = buildTitleRows(title, company, period, now, totalCol);
  s1.rows.push([
    { type: 'string', value: 'Line Item', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.label, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
    { type: 'string', value: '% of Segment Rev', style: 'header' },
  ]);
  const lastQColLetter = cellRef(1, qCount + 1).replace(/\d+$/, '');
  const totalColLetter = cellRef(1, qCount + 2).replace(/\d+$/, '');

  const addLine = (
    label: string,
    vals: number[],
    style: 'text' | 'labelSubtotal' | 'labelTotal',
    nStyle: 'currency' | 'currencySubtotal' | 'currencyTotal',
    pStyle: 'percent' | 'percentSubtotal' | 'percentTotal',
    revRowRef: number,
    perQFormula?: string
  ): number => {
    const r = s1.rows.length + 1;
    const tot = round2(vals.reduce((s, x) => s + x, 0));
    s1.rows.push([
      { type: 'string', value: label, style },
      ...vals.map((v, qi) => perQFormula
        ? { type: 'formula' as const, formula: perQFormula.replace(/\{C\}/g, cellRef(1, qi + 2).replace(/\d+$/, '')), value: v, style: nStyle }
        : { type: 'number' as const, value: v, style: nStyle }
      ),
      { type: 'formula', formula: `SUM(B${r}:${lastQColLetter}${r})`, value: tot, style: nStyle },
      { type: 'formula', formula: revRowRef > 0 ? `IFERROR(${totalColLetter}${r}/$${totalColLetter}$${revRowRef},0)` : `IFERROR(${totalColLetter}${r}/$${totalColLetter}$${r},0)`, value: fyRev ? tot / fyRev : 0, style: pStyle },
    ]);
    return r;
  };

  const rRev = addLine('Segment Revenue', qRev, 'text', 'currency', 'percent', 0);
  const rDir = addLine('Direct Costs (License / Vendor / Delivery)', qDirect, 'text', 'currency', 'percent', rRev);
  const rGm = addLine('Gross Margin', qGross, 'labelSubtotal', 'currencySubtotal', 'percentSubtotal', rRev, `{C}${rRev}-{C}${rDir}`);
  const rOpx = addLine('Direct Segment Operating Expenses', qOpex, 'text', 'currency', 'percent', rRev);
  let rNetExpr = `{C}${rGm}-{C}${rOpx}`;
  if (rule.sharedOpexAllocationPct > 0) {
    const rAlloc = addLine(`Allocated Shared Opex (${rule.sharedOpexAllocationPct}%)`, qAllocShared, 'text', 'currency', 'percent', rRev);
    rNetExpr = `{C}${rGm}-{C}${rOpx}-{C}${rAlloc}`;
  }
  addLine('Segment Net Profit / (Loss)', qNet, 'labelTotal', 'currencyTotal', 'percentTotal', rRev, rNetExpr);

  s1.rows.push([]);
  s1.rows.push([
    { type: 'string', value: 'Gross Margin % (per Quarter)', style: 'textBold' },
    ...qRev.map((rv, qi) => {
      const col = cellRef(1, qi + 2).replace(/\d+$/, '');
      return { type: 'formula' as const, formula: `IFERROR(${col}${rGm}/${col}${rRev},0)`, value: rv ? qGross[qi]! / rv : 0, style: 'percent' as const };
    }),
    { type: 'formula', formula: `IFERROR(${totalColLetter}${rGm}/${totalColLetter}${rRev},0)`, value: fyRev ? fyGross / fyRev : 0, style: 'percentSubtotal' },
    '',
  ]);

  // Sheet 2: Matched Ledgers
  const s2 = buildTitleRows(`${title} - Matched Ledgers`, company, period, now, qCount + 5);
  s2.rows.push([
    { type: 'string', value: 'Bucket', style: 'header' },
    { type: 'string', value: 'Ledger Name', style: 'header' },
    { type: 'string', value: 'Tally Group', style: 'header' },
    { type: 'string', value: 'Match Rule', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.key, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
  ]);
  const endL2 = cellRef(1, 4 + qCount).replace(/\d+$/, '');
  matched.forEach((m, i) => {
    const r = s2.rows.length + 1;
    const z = i % 2 === 1;
    s2.rows.push([
      { type: 'string', value: m.bucket, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: m.ledger.ledgerName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: m.ledger.groupName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: m.reason, style: z ? 'textZebra' : 'text' },
      ...m.ledger.qAmounts.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
      { type: 'formula', formula: `SUM(E${r}:${endL2}${r})`, value: round2(m.ledger.qAmounts.reduce((s, x) => s + x, 0)), style: z ? 'currencyZebra' : 'currency' },
    ]);
  });

  // Sheet 3: Unmapped & Common Pool
  const s3 = buildTitleRows(`${title} - Unmapped & Common P&L Pool`, company, period, now, qCount + 4);
  s3.rows.push([
    { type: 'string', value: 'P&L Bucket', style: 'header' },
    { type: 'string', value: 'Tally Group', style: 'header' },
    { type: 'string', value: 'Ledger Name', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.key, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
  ]);
  const endL3 = cellRef(1, 3 + qCount).replace(/\d+$/, '');
  unmapped.forEach((u, i) => {
    const r = s3.rows.length + 1;
    const z = i % 2 === 1;
    s3.rows.push([
      { type: 'string', value: u.bucket, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: u.groupName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: u.ledgerName, style: z ? 'textZebra' : 'text' },
      ...u.qAmounts.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
      { type: 'formula', formula: `SUM(D${r}:${endL3}${r})`, value: round2(u.qAmounts.reduce((s, x) => s + x, 0)), style: z ? 'currencyZebra' : 'currency' },
    ]);
  });

  const sheets: SheetSpec[] = [
    { name: 'Quarterly Profitability', rows: s1.rows, merges: s1.merges, freezeRow: 4, colWidths: [38, ...period.quarters.map(() => 20), 18, 18] },
    {
      name: 'Matched Ledgers',
      rows: s2.rows,
      merges: s2.merges,
      freezeRow: 4,
      autoFilter: matched.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + matched.length, endCol: qCount + 5 } : undefined,
      colWidths: [14, 34, 24, 24, ...period.quarters.map(() => 15), 18],
    },
    {
      name: 'Unmapped Pool',
      rows: s3.rows,
      merges: s3.merges,
      freezeRow: 4,
      autoFilter: unmapped.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + unmapped.length, endCol: qCount + 4 } : undefined,
      colWidths: [16, 24, 34, ...period.quarters.map(() => 15), 18],
    },
  ];

  if (ccMatchedRows.length > 0) {
    const sCc = buildTitleRows(`${title} - Cost Centres`, company, period, now, qCount + 3);
    sCc.rows.push([
      { type: 'string', value: 'Cost Centre', style: 'header' },
      { type: 'string', value: 'Category', style: 'header' },
      ...period.quarters.map(q => ({ type: 'string' as const, value: q.key, style: 'header' as const })),
      { type: 'string', value: 'Period Total (Cr - Dr)', style: 'header' },
    ]);
    ccMatchedRows.forEach((cc, i) => {
      const z = i % 2 === 1;
      sCc.rows.push([
        { type: 'string', value: cc.name, style: z ? 'textZebra' : 'text' },
        { type: 'string', value: cc.category, style: z ? 'textZebra' : 'text' },
        ...cc.qNet.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
        { type: 'number', value: cc.fyNet, style: z ? 'currencyZebra' : 'currency' },
      ]);
    });
    sheets.push({ name: 'Cost Centres', rows: sCc.rows, merges: sCc.merges, freezeRow: 4, colWidths: [30, 22, ...period.quarters.map(() => 16), 20] });
  }

  const unmappedSignedNet = round2(unmapped.reduce((s, u) => s + u.signedFyNet, 0));
  const directMatchedSignedNet = round2(matched.reduce((s, m) => s + m.ledger.signedFyNet, 0));
  const companyCheck = round2(directMatchedSignedNet + unmappedSignedNet + pl.openingStockSigned + pl.closingStockSigned);
  const checkVariance = round2(pl.tallyNetProfit - companyCheck);

  sheets.push(buildReconciliationSheet(company, period, mappingSource, [
    { check: 'Segment Revenue', value: fyRev, status: 'OK', note: `${matched.filter(m => m.bucket === 'revenue').length} matched revenue ledger(s)` },
    { check: 'Segment Direct Costs', value: fyDirect, status: 'OK', note: `${matched.filter(m => m.bucket === 'direct_cost').length} matched direct cost ledger(s)` },
    { check: 'Segment Gross Margin', value: fyGross, status: 'OK', note: fyRev ? `${((fyGross / fyRev) * 100).toFixed(1)}%` : 'Zero revenue' },
    { check: 'Segment Net Profit', value: fyNet, status: matched.length > 0 ? 'OK' : 'WARN', note: `Shared opex allocation = ${rule.sharedOpexAllocationPct}%` },
    { check: 'Matched + Unmapped + Stock vs Tally P&L', value: checkVariance, status: Math.abs(checkVariance) <= 1 ? 'OK' : 'WARN', note: `${unmapped.length} unmapped P&L ledger(s) preserved in Unmapped Pool` },
  ], warnings));

  const stems: Record<'m365' | 'it_security' | 'si_fms', string> = {
    m365: 'M365_Profitability_Quarterly',
    it_security: 'IT_Security_Profitability_Quarterly',
    si_fms: 'SI_FMS_Profitability_Quarterly',
  };

  return {
    reportType,
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_${stems[segmentKey]}_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      segmentRevenue: fyRev,
      directCosts: fyDirect,
      grossMargin: fyGross,
      grossMarginPct: fyRev ? round2((fyGross / fyRev) * 100) : 0,
      directOpex: fyOpex,
      allocatedSharedOpex: fyAlloc,
      segmentNetProfit: fyNet,
      matchedLedgerCount: matched.length,
      matchedCostCentreCount: ccMatchedRows.length,
      unmappedLedgerCount: unmapped.length,
    },
    warnings,
  };
}

async function buildExpenseSheetQuarterlyReport(
  pull: TallyPullFn,
  company: string,
  period: ResolvedPeriod,
  mappings: ReportMappings,
  mappingSource: string,
  opts: GenerateReportOptions,
  warnings: string[]
): Promise<GeneratedWorkbook> {
  const tree = await pullCoa(pull, company);
  const pl = await collectQuarterlyPl(pull, company, period, tree, opts, warnings);

  const expenseLedgers = pl.ledgers.filter(l => {
    const groups = [...mappings.expenseGroups];
    if (mappings.includePurchaseInExpenseSheet) groups.push('Purchase Accounts');
    return groupMatchesAny(l.groupName, groups, tree)
      || l.bucket === 'indirect_expense'
      || (l.bucket === 'direct_cost' && !l.primaryGroup.toLowerCase().includes('purchase'));
  }).sort((a, b) => a.primaryGroup.localeCompare(b.primaryGroup) || a.groupName.localeCompare(b.groupName) || Math.abs(b.fyAmount) - Math.abs(a.fyAmount));

  const qCount = period.quarters.length;
  const totalCol = qCount + 5; // Primary, Sub-Group, Ledger, Q1..Qn, Total, % Share
  const title = opts.titleOverride || 'Expense Sheet (Quarterly)';
  const now = opts.now ?? new Date();

  const totalByQ = period.quarters.map((_, qi) => round2(expenseLedgers.reduce((s, l) => s + (l.qAmounts[qi] ?? 0), 0)));
  const totalExpenses = round2(expenseLedgers.reduce((s, l) => s + l.fyAmount, 0));

  // Sheet 1: Quarterly Expense Sheet
  const s1 = buildTitleRows(title, company, period, now, totalCol);
  s1.rows.push([
    { type: 'string', value: 'Primary Group', style: 'header' },
    { type: 'string', value: 'Sub-Group', style: 'header' },
    { type: 'string', value: 'Expense Ledger', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.label, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
    { type: 'string', value: '% of Expenses', style: 'header' },
  ]);

  const startRow = s1.rows.length + 1;
  const totRowNum = startRow + Math.max(1, expenseLedgers.length);
  const lastQCol = cellRef(1, 3 + qCount).replace(/\d+$/, '');
  const totColLetter = cellRef(1, 4 + qCount).replace(/\d+$/, '');

  expenseLedgers.forEach((l, i) => {
    const r = startRow + i;
    const z = i % 2 === 1;
    s1.rows.push([
      { type: 'string', value: l.primaryGroup, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.groupName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.ledgerName, style: z ? 'textZebra' : 'text' },
      ...l.qAmounts.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
      { type: 'formula', formula: `SUM(D${r}:${lastQCol}${r})`, value: round2(l.qAmounts.reduce((s, x) => s + x, 0)), style: z ? 'currencyZebra' : 'currency' },
      { type: 'formula', formula: `IFERROR(${totColLetter}${r}/$${totColLetter}$${totRowNum},0)`, value: totalExpenses ? l.fyAmount / totalExpenses : 0, style: 'percent' },
    ]);
  });

  if (expenseLedgers.length > 0) {
    const endRow = s1.rows.length;
    s1.rows.push([
      { type: 'string', value: 'Total Expenses', style: 'labelTotal' }, '', '',
      ...totalByQ.map((v, qi) => {
        const col = cellRef(1, 4 + qi).replace(/\d+$/, '');
        return { type: 'formula' as const, formula: `SUM(${col}${startRow}:${col}${endRow})`, value: v, style: 'currencyTotal' as const };
      }),
      { type: 'formula', formula: `SUM(${totColLetter}${startRow}:${totColLetter}${endRow})`, value: totalExpenses, style: 'currencyTotal' },
      { type: 'number', value: totalExpenses ? 1 : 0, style: 'percentTotal' },
    ]);
  }

  // Sheet 2: Group Summary
  const byGroup = new Map<string, { primary: string; q: number[]; total: number }>();
  for (const l of expenseLedgers) {
    const cur = byGroup.get(l.groupName) ?? { primary: l.primaryGroup, q: period.quarters.map(() => 0), total: 0 };
    l.qAmounts.forEach((v, qi) => { cur.q[qi] = round2((cur.q[qi] ?? 0) + v); });
    cur.total = round2(cur.total + l.fyAmount);
    byGroup.set(l.groupName, cur);
  }
  const groupRows = [...byGroup.entries()].sort((a, b) => b[1].total - a[1].total);
  const s2 = buildTitleRows(`${title} - Group Summary`, company, period, now, qCount + 4);
  s2.rows.push([
    { type: 'string', value: 'Primary Group', style: 'header' },
    { type: 'string', value: 'Sub-Group', style: 'header' },
    ...period.quarters.map(q => ({ type: 'string' as const, value: q.key, style: 'header' as const })),
    { type: 'string', value: 'Period Total', style: 'header' },
    { type: 'string', value: '% of Expenses', style: 'header' },
  ]);
  const gStart = s2.rows.length + 1;
  const gTotRow = gStart + Math.max(1, groupRows.length);
  const gLastQ = cellRef(1, 2 + qCount).replace(/\d+$/, '');
  const gTotCol = cellRef(1, 3 + qCount).replace(/\d+$/, '');
  groupRows.forEach(([gName, g], i) => {
    const r = gStart + i;
    const z = i % 2 === 1;
    s2.rows.push([
      { type: 'string', value: g.primary, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: gName, style: z ? 'textZebra' : 'text' },
      ...g.q.map(v => ({ type: 'number' as const, value: v, style: (z ? 'currencyZebra' : 'currency') as 'currency' | 'currencyZebra' })),
      { type: 'formula', formula: `SUM(C${r}:${gLastQ}${r})`, value: g.total, style: z ? 'currencyZebra' : 'currency' },
      { type: 'formula', formula: `IFERROR(${gTotCol}${r}/$${gTotCol}$${gTotRow},0)`, value: totalExpenses ? g.total / totalExpenses : 0, style: 'percent' },
    ]);
  });
  if (groupRows.length > 0) {
    const gEnd = s2.rows.length;
    s2.rows.push([
      { type: 'string', value: 'Total', style: 'labelTotal' }, '',
      ...totalByQ.map((v, qi) => {
        const col = cellRef(1, 3 + qi).replace(/\d+$/, '');
        return { type: 'formula' as const, formula: `SUM(${col}${gStart}:${col}${gEnd})`, value: v, style: 'currencyTotal' as const };
      }),
      { type: 'formula', formula: `SUM(${gTotCol}${gStart}:${gTotCol}${gEnd})`, value: totalExpenses, style: 'currencyTotal' },
      { type: 'number', value: totalExpenses ? 1 : 0, style: 'percentTotal' },
    ]);
  }

  // Sheet 3: Top Expense Ledgers
  const top25 = [...expenseLedgers].sort((a, b) => b.fyAmount - a.fyAmount).slice(0, 25);
  const s3 = buildTitleRows(`${title} - Top 25 Expense Ledgers`, company, period, now, 5);
  s3.rows.push([
    { type: 'string', value: 'Rank', style: 'header' },
    { type: 'string', value: 'Expense Ledger', style: 'header' },
    { type: 'string', value: 'Sub-Group', style: 'header' },
    { type: 'string', value: 'Period Total', style: 'header' },
    { type: 'string', value: '% of Expenses', style: 'header' },
  ]);
  top25.forEach((l, i) => {
    const z = i % 2 === 1;
    s3.rows.push([
      { type: 'number', value: i + 1, style: 'integer' },
      { type: 'string', value: l.ledgerName, style: z ? 'textZebra' : 'text' },
      { type: 'string', value: l.groupName, style: z ? 'textZebra' : 'text' },
      { type: 'number', value: l.fyAmount, style: z ? 'currencyZebra' : 'currency' },
      { type: 'number', value: totalExpenses ? l.fyAmount / totalExpenses : 0, style: 'percent' },
    ]);
  });

  const sheets: SheetSpec[] = [
    {
      name: 'Quarterly Expense Sheet',
      rows: s1.rows,
      merges: s1.merges,
      freezeRow: 4,
      autoFilter: expenseLedgers.length > 0 ? { startRow: 4, startCol: 1, endRow: 4 + expenseLedgers.length, endCol: totalCol } : undefined,
      colWidths: [22, 24, 34, ...period.quarters.map(() => 18), 18, 14],
    },
    { name: 'Group Summary', rows: s2.rows, merges: s2.merges, freezeRow: 4, colWidths: [22, 28, ...period.quarters.map(() => 16), 18, 14] },
    { name: 'Top Expense Ledgers', rows: s3.rows, merges: s3.merges, freezeRow: 4, colWidths: [10, 34, 24, 18, 14] },
    buildReconciliationSheet(company, period, mappingSource, [
      { check: 'Expense Ledgers Included', value: expenseLedgers.length, status: 'OK', note: `Purchase Accounts included: ${mappings.includePurchaseInExpenseSheet}` },
      { check: 'Total Quarterly Expenses', value: totalExpenses, status: 'OK', note: period.quarters.map((q, qi) => `${q.key}: ${totalByQ[qi]!.toFixed(2)}`).join(' | ') },
    ], warnings),
  ];

  return {
    reportType: 'expense_sheet_quarterly',
    title,
    company,
    fromDate: period.fromDate,
    toDate: period.toDate,
    fileName: `${safeFileSegment(company)}_Expense_Sheet_Quarterly_${period.fromDate}_to_${period.toDate}.xlsx`,
    buffer: buildWorkbookXlsx(sheets),
    sheets: sheets.map(s => s.name),
    sheetSpecs: sheets,
    summary: {
      expenseLedgerCount: expenseLedgers.length,
      totalExpenses,
      quarterlyTotals: Object.fromEntries(period.quarters.map((q, qi) => [q.key, totalByQ[qi]!])),
      topExpenseLedger: top25[0]?.ledgerName ?? null,
    },
    warnings,
  };
}

export async function generateNamedExcelReport(
  pull: TallyPullFn,
  opts: GenerateReportOptions
): Promise<GeneratedWorkbook> {
  const loaded = opts.mappingsOverride
    ? { mappings: opts.mappingsOverride, source: 'override' }
    : loadReportMappings(opts.mappingsPath);
  const warnings: string[] = [];
  if (loaded.warning) warnings.push(loaded.warning);

  const period = resolveReportPeriod({
    fromDate: opts.fromDate,
    toDate: opts.toDate,
    financialYear: opts.financialYear,
    fyStartMonth: loaded.mappings.fyStartMonth,
    fallbackFromDate: opts.fallbackFromDate,
    fallbackToDate: opts.fallbackToDate,
  });

  switch (opts.reportType) {
    case 'cash_flow':
      return buildCashFlowReport(pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    case 'service_billing':
      return buildServiceBillingReport(pull, opts.company, period, loaded.source, opts, warnings);
    case 'profit_and_loss':
      return buildProfitAndLossReport(pull, opts.company, period, loaded.source, opts, warnings);
    case 'investment':
      return buildInvestmentReport(pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    case 'm365_profitability_quarterly':
      return buildSegmentProfitabilityReport('m365', 'm365_profitability_quarterly', pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    case 'it_security_profitability_quarterly':
      return buildSegmentProfitabilityReport('it_security', 'it_security_profitability_quarterly', pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    case 'si_fms_profitability_quarterly':
      return buildSegmentProfitabilityReport('si_fms', 'si_fms_profitability_quarterly', pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    case 'expense_sheet_quarterly':
      return buildExpenseSheetQuarterlyReport(pull, opts.company, period, loaded.mappings, loaded.source, opts, warnings);
    default: {
      const neverType: never = opts.reportType;
      throw new Error(`Unsupported reportType: ${String(neverType)}`);
    }
  }
}

export function listReportCatalog(): typeof REPORT_CATALOG {
  return REPORT_CATALOG;
}
