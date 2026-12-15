import assert from 'node:assert/strict';
import test from 'node:test';
import { readXlsx } from './spreadsheet.mjs';
import { generateNamedExcelReport } from './reports/calculators.mjs';
import { resolveReportPeriod, splitIntoQuarters } from './reports/periods.mjs';
import type { TallyPullFn } from './reports/types.mjs';

const COA_FIXTURE = [
  { group_name: 'Bank Accounts', group_parent: 'Current Assets', bs_pl: 'BS', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Cash-in-Hand', group_parent: 'Current Assets', bs_pl: 'BS', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Current Assets', group_parent: '', bs_pl: 'BS', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Investments', group_parent: '', bs_pl: 'BS', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Fixed Assets', group_parent: '', bs_pl: 'BS', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Loans (Liability)', group_parent: '', bs_pl: 'BS', dr_cr: 'C', affects_gross_profit: 'N' },
  { group_name: 'Sales Accounts', group_parent: '', bs_pl: 'PL', dr_cr: 'C', affects_gross_profit: 'Y' },
  { group_name: 'Purchase Accounts', group_parent: '', bs_pl: 'PL', dr_cr: 'D', affects_gross_profit: 'Y' },
  { group_name: 'Direct Expenses', group_parent: '', bs_pl: 'PL', dr_cr: 'D', affects_gross_profit: 'Y' },
  { group_name: 'Indirect Incomes', group_parent: '', bs_pl: 'PL', dr_cr: 'C', affects_gross_profit: 'N' },
  { group_name: 'Indirect Expenses', group_parent: '', bs_pl: 'PL', dr_cr: 'D', affects_gross_profit: 'N' },
  { group_name: 'Employee Benefit Expenses', group_parent: 'Indirect Expenses', bs_pl: 'PL', dr_cr: 'D', affects_gross_profit: 'N' },
];

function createSyntheticPull(): TallyPullFn {
  // Quarterly P&L activity (Debit negative, Credit positive)
  const qActivity: Record<string, Array<{ ledger_name: string; group_name: string; amount: number }>> = {
    '2025-04-01..2025-06-30': [
      { ledger_name: 'M365 Subscription Revenue', group_name: 'Sales Accounts', amount: 100000 },
      { ledger_name: 'IT Security Managed SOC', group_name: 'Sales Accounts', amount: 80000 },
      { ledger_name: 'SI & FMS AMC Billing', group_name: 'Sales Accounts', amount: 120000 },
      { ledger_name: 'M365 CSP License Cost', group_name: 'Purchase Accounts', amount: -60000 },
      { ledger_name: 'Firewall & EDR Vendor Cost', group_name: 'Purchase Accounts', amount: -35000 },
      { ledger_name: 'FMS Onsite Engineers Cost', group_name: 'Direct Expenses', amount: -50000 },
      { ledger_name: 'Interest on FD', group_name: 'Indirect Incomes', amount: 5000 },
      { ledger_name: 'Office Rent', group_name: 'Indirect Expenses', amount: -20000 },
      { ledger_name: 'Staff Salaries', group_name: 'Employee Benefit Expenses', amount: -30000 },
    ],
    '2025-07-01..2025-09-30': [
      { ledger_name: 'M365 Subscription Revenue', group_name: 'Sales Accounts', amount: 120000 },
      { ledger_name: 'IT Security Managed SOC', group_name: 'Sales Accounts', amount: 90000 },
      { ledger_name: 'SI & FMS AMC Billing', group_name: 'Sales Accounts', amount: 130000 },
      { ledger_name: 'M365 CSP License Cost', group_name: 'Purchase Accounts', amount: -70000 },
      { ledger_name: 'Firewall & EDR Vendor Cost', group_name: 'Purchase Accounts', amount: -40000 },
      { ledger_name: 'FMS Onsite Engineers Cost', group_name: 'Direct Expenses', amount: -55000 },
      { ledger_name: 'Interest on FD', group_name: 'Indirect Incomes', amount: 5000 },
      { ledger_name: 'Office Rent', group_name: 'Indirect Expenses', amount: -20000 },
      { ledger_name: 'Staff Salaries', group_name: 'Employee Benefit Expenses', amount: -32000 },
    ],
    '2025-10-01..2025-12-31': [
      { ledger_name: 'M365 Subscription Revenue', group_name: 'Sales Accounts', amount: 110000 },
      { ledger_name: 'IT Security Managed SOC', group_name: 'Sales Accounts', amount: 100000 },
      { ledger_name: 'SI & FMS AMC Billing', group_name: 'Sales Accounts', amount: 140000 },
      { ledger_name: 'M365 CSP License Cost', group_name: 'Purchase Accounts', amount: -65000 },
      { ledger_name: 'Firewall & EDR Vendor Cost', group_name: 'Purchase Accounts', amount: -45000 },
      { ledger_name: 'FMS Onsite Engineers Cost', group_name: 'Direct Expenses', amount: -60000 },
      { ledger_name: 'Interest on FD', group_name: 'Indirect Incomes', amount: 5000 },
      { ledger_name: 'Office Rent', group_name: 'Indirect Expenses', amount: -20000 },
      { ledger_name: 'Staff Salaries', group_name: 'Employee Benefit Expenses', amount: -34000 },
    ],
    '2026-01-01..2026-03-31': [
      { ledger_name: 'M365 Subscription Revenue', group_name: 'Sales Accounts', amount: 130000 },
      { ledger_name: 'IT Security Managed SOC', group_name: 'Sales Accounts', amount: 110000 },
      { ledger_name: 'SI & FMS AMC Billing', group_name: 'Sales Accounts', amount: 150000 },
      { ledger_name: 'M365 CSP License Cost', group_name: 'Purchase Accounts', amount: -75000 },
      { ledger_name: 'Firewall & EDR Vendor Cost', group_name: 'Purchase Accounts', amount: -50000 },
      { ledger_name: 'FMS Onsite Engineers Cost', group_name: 'Direct Expenses', amount: -65000 },
      { ledger_name: 'Interest on FD', group_name: 'Indirect Incomes', amount: 5000 },
      { ledger_name: 'Office Rent', group_name: 'Indirect Expenses', amount: -20000 },
      { ledger_name: 'Staff Salaries', group_name: 'Employee Benefit Expenses', amount: -36000 },
    ],
  };

  const fullPlLedgers = new Map<string, { ledger_name: string; group_name: string; amount: number }>();
  for (const rows of Object.values(qActivity)) {
    for (const r of rows) {
      const prev = fullPlLedgers.get(r.ledger_name);
      fullPlLedgers.set(r.ledger_name, {
        ledger_name: r.ledger_name,
        group_name: r.group_name,
        amount: (prev?.amount ?? 0) + r.amount,
      });
    }
  }

  return async (reportName, params) => {
    const from = params.get('fromDate') as string | undefined;
    const to = params.get('toDate') as string | undefined;
    const key = `${from}..${to}`;

    if (reportName === 'chart-of-accounts') return { data: COA_FIXTURE };

    if (reportName === 'profit-loss') {
      if (key === '2025-04-01..2026-03-31') return { data: [...fullPlLedgers.values()] };
      return { data: qActivity[key] ?? [] };
    }

    if (reportName === 'ledger-period-summary') {
      const plRows = key === '2025-04-01..2026-03-31' ? [...fullPlLedgers.values()] : (qActivity[key] ?? []);
      const base = plRows.map(r => ({
        ledger_name: r.ledger_name,
        group_name: r.group_name,
        is_revenue: true,
        opening_balance: 0,
        closing_balance: r.amount,
      }));
      if (key === '2025-04-01..2026-03-31') {
        base.push(
          { ledger_name: 'HDFC Bank', group_name: 'Bank Accounts', is_revenue: false, opening_balance: -100000, closing_balance: -280000 },
          { ledger_name: 'Cash-in-Hand', group_name: 'Cash-in-Hand', is_revenue: false, opening_balance: -20000, closing_balance: -10000 },
          { ledger_name: 'HDFC Mutual Fund', group_name: 'Investments', is_revenue: false, opening_balance: -50000, closing_balance: -100000 },
          { ledger_name: 'Term Loan HDFC', group_name: 'Loans (Liability)', is_revenue: false, opening_balance: 100000, closing_balance: 80000 },
          { ledger_name: 'Acme Corp', group_name: 'Bank Accounts', is_revenue: false, opening_balance: 0, closing_balance: 0 }
        );
      }
      return { data: base };
    }

    if (reportName === 'ledger-account') {
      const ledger = String(params.get('ledgerName') ?? '');
      if (ledger === 'HDFC Bank') {
        return {
          data: [
            { date: '2025-04-01', voucher_type: 'Opening', voucher_number: '', party_ledger: '', amount: -100000, narration: '' },
            { date: '2025-05-10', voucher_type: 'Receipt', voucher_number: 'R-01', party_ledger: 'Customer Alpha', amount: -300000, narration: 'M365 collection' },
            { date: '2025-06-15', voucher_type: 'Payment', voucher_number: 'P-01', party_ledger: 'Office Rent', amount: 60000, narration: 'Q1 rent' },
            { date: '2025-07-05', voucher_type: 'Payment', voucher_number: 'P-02', party_ledger: 'HDFC Mutual Fund', amount: 50000, narration: 'MF investment' },
            { date: '2025-08-20', voucher_type: 'Payment', voucher_number: 'P-03', party_ledger: 'Term Loan HDFC', amount: 20000, narration: 'Loan repayment' },
            { date: '2025-09-01', voucher_type: 'Contra', voucher_number: 'C-01', party_ledger: 'Cash-in-Hand', amount: -10000, narration: 'Cash deposit' },
          ],
        };
      }
      if (ledger === 'Cash-in-Hand') {
        return {
          data: [
            { date: '2025-04-01', voucher_type: 'Opening', voucher_number: '', party_ledger: '', amount: -20000, narration: '' },
            { date: '2025-09-01', voucher_type: 'Contra', voucher_number: 'C-01', party_ledger: 'HDFC Bank', amount: 10000, narration: 'Cash deposit' },
          ],
        };
      }
      if (ledger === 'HDFC Mutual Fund') {
        return {
          data: [
            { date: '2025-04-01', voucher_type: 'Opening', voucher_number: '', party_ledger: '', amount: -50000, narration: '' },
            { date: '2025-07-05', voucher_type: 'Payment', voucher_number: 'P-02', party_ledger: 'HDFC Bank', amount: -50000, narration: 'SIP lump sum' },
          ],
        };
      }
      if (ledger === 'Interest on FD') {
        return {
          data: [
            { date: '2025-06-30', voucher_type: 'Journal', voucher_number: 'J-01', party_ledger: 'HDFC Bank', amount: 20000, narration: 'FD interest accrued' },
          ],
        };
      }
      return { data: [] };
    }

    if (reportName === 'sales-service-register') {
      return {
        data: [
          {
            master_id: '101', date: '2025-05-05', voucher_type: 'Sales', voucher_number: 'INV-001',
            party_name: 'Client One Pvt Ltd', party_gstin: '27AAACC1206D1ZG',
            income_ledger: 'M365 Subscription Revenue', taxable_value: 100000, cgst_amount: 9000, sgst_amount: 9000, igst_amount: 0,
            invoice_value: 118000, reference: 'PO-1', narration: 'Annual M365 seats', cost_centre: 'M365',
          },
          {
            master_id: '102', date: '2025-08-12', voucher_type: 'Sales', voucher_number: 'INV-002',
            party_name: 'Client Two Ltd', party_gstin: '',
            income_ledger: 'SI & FMS AMC Billing', taxable_value: 50000, cgst_amount: 0, sgst_amount: 0, igst_amount: 0,
            invoice_value: 50000, reference: 'PO-2', narration: 'Exempt support service', cost_centre: 'SI & FMS',
          },
          {
            master_id: '103', date: '2025-09-18', voucher_type: 'Credit Note', voucher_number: 'CN-001',
            party_name: 'Client One Pvt Ltd', party_gstin: '27AAACC1206D1ZG',
            income_ledger: 'M365 Subscription Revenue', taxable_value: 10000, cgst_amount: 900, sgst_amount: 900, igst_amount: 0,
            invoice_value: 11800, reference: 'INV-001', narration: 'Seat reduction', cost_centre: 'M365',
          },
        ],
      };
    }

    if (reportName === 'bills-outstanding') {
      return {
        data: [
          { bill_date: '2025-05-05', reference_number: 'INV-001', outstanding_amount: 25000, party_name: 'Client One Pvt Ltd', overdue_days: 45 },
        ],
      };
    }

    if (reportName === 'cost-centre-summary') {
      return {
        data: [
          { name: 'M365', parent: '', category: 'Business Line', opening_balance: 0, net_debit: 50000, net_credit: 115000, closing_balance: 65000 },
          { name: 'IT Security', parent: '', category: 'Business Line', opening_balance: 0, net_debit: 40000, net_credit: 95000, closing_balance: 55000 },
          { name: 'SI & FMS', parent: '', category: 'Business Line', opening_balance: 0, net_debit: 60000, net_credit: 135000, closing_balance: 75000 },
        ],
      };
    }

    return { error: `Unexpected test pull: ${reportName}` };
  };
}

test('resolveReportPeriod and splitIntoQuarters follow Indian FY quarters cleanly', () => {
  const period = resolveReportPeriod({ financialYear: '2025-26' });
  assert.equal(period.fromDate, '2025-04-01');
  assert.equal(period.toDate, '2026-03-31');
  assert.equal(period.quarters.length, 4);
  assert.deepEqual(period.quarters.map(q => [q.key, q.fromDate, q.toDate]), [
    ['Q1', '2025-04-01', '2025-06-30'],
    ['Q2', '2025-07-01', '2025-09-30'],
    ['Q3', '2025-10-01', '2025-12-31'],
    ['Q4', '2026-01-01', '2026-03-31'],
  ]);

  const partial = splitIntoQuarters('2025-05-15', '2025-10-10');
  assert.deepEqual(partial.map(q => [q.key, q.fromDate, q.toDate]), [
    ['Q1', '2025-05-15', '2025-06-30'],
    ['Q2', '2025-07-01', '2025-09-30'],
    ['Q3', '2025-10-01', '2025-10-10'],
  ]);
});

test('all 8 management Excel reports generate valid reconciled workbooks', async () => {
  const pull = createSyntheticPull();
  const baseOpts = { company: 'Matrix3D Sandbox', financialYear: '2025-26' };

  // 1. Cash Flow
  const cf = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'cash_flow' });
  assert.equal(cf.summary.openingCashAndBank, 120000);
  assert.equal(cf.summary.operatingNet, 240000); // +300k - 60k
  assert.equal(cf.summary.investingNet, -50000); // -50k MF
  assert.equal(cf.summary.financingNet, -20000); // -20k Loan
  assert.equal(cf.summary.netCashFlow, 170000);
  assert.equal(cf.summary.closingCashAndBank, 290000); // 280k + 10k
  assert.equal(cf.summary.reconciliationVariance, 0);
  assert.ok(readXlsx(cf.buffer, 'Cash Flow Summary').rows.length > 5);

  // 2. Service Billing (includes non-GST invoice + credit note deduction)
  const sb = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'service_billing' });
  assert.equal(sb.summary.invoiceCount, 3);
  assert.equal(sb.summary.creditNoteCount, 1);
  assert.equal(sb.summary.totalTaxable, 140000); // 100k + 50k - 10k
  assert.equal(sb.summary.totalTax, 16200); // 18k - 1.8k
  assert.equal(sb.summary.totalBilled, 156200);
  assert.ok(readXlsx(sb.buffer, 'Customer Summary').rows.length > 5);

  // 3. Profit & Loss Statement
  const pl = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'profit_and_loss' });
  assert.equal(pl.summary.totalRevenue, 1380000);
  assert.equal(pl.summary.totalDirectCosts, 670000);
  assert.equal(pl.summary.grossProfit, 710000);
  assert.equal(pl.summary.otherIncome, 20000);
  assert.equal(pl.summary.indirectExpenses, 212000);
  assert.equal(pl.summary.netProfit, 518000);
  assert.equal(pl.summary.reconciliationVariance, 0);
  assert.deepEqual(pl.sheets, ['Profit & Loss (Tally)', 'P&L Statement', 'Quarterly Comparison', 'Ledger Schedule', 'Reconciliation']);
  const tAcc = readXlsx(pl.buffer, 'Profit & Loss (Tally)');
  assert.ok(tAcc.rows.some(r => r.cells.includes('Gross Profit c/o') && r.cells.includes(710000)));
  assert.ok(tAcc.rows.some(r => r.cells.includes('Gross Profit b/f') && r.cells.includes(710000)));
  assert.ok(tAcc.rows.some(r => String(r.cells[0] ?? '').startsWith('Nett Profit') && r.cells.includes(518000)));
  assert.ok(readXlsx(pl.buffer, 'P&L Statement').rows.length > 10);

  // 4. Investment Report
  const inv = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'investment' });
  assert.equal(inv.summary.investmentLedgerCount, 1);
  assert.equal(inv.summary.openingBalance, 50000);
  assert.equal(inv.summary.additions, 50000);
  assert.equal(inv.summary.closingBalance, 100000);
  assert.equal(inv.summary.investmentIncome, 20000);
  assert.ok(readXlsx(inv.buffer, 'Investment Summary').rows.length > 5);

  // 5. M365 Profitability_Quarterly
  const m365 = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'm365_profitability_quarterly' });
  assert.equal(m365.summary.segmentRevenue, 460000);
  assert.equal(m365.summary.directCosts, 270000);
  assert.equal(m365.summary.grossMargin, 190000);
  assert.equal(m365.summary.matchedCostCentreCount, 1);
  assert.ok(readXlsx(m365.buffer, 'Quarterly Profitability').rows.length > 5);

  // 6. IT Security Profitability_Quarterly
  const sec = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'it_security_profitability_quarterly' });
  assert.equal(sec.summary.segmentRevenue, 380000);
  assert.equal(sec.summary.directCosts, 170000);
  assert.equal(sec.summary.grossMargin, 210000);
  assert.ok(readXlsx(sec.buffer, 'Matched Ledgers').rows.length > 4);

  // 7. SI & FMS Profitability_Quarterly
  const si = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'si_fms_profitability_quarterly' });
  assert.equal(si.summary.segmentRevenue, 540000);
  assert.equal(si.summary.directCosts, 230000);
  assert.equal(si.summary.grossMargin, 310000);
  assert.ok(readXlsx(si.buffer, 'Unmapped Pool').rows.length > 4);

  // 8. Expense Sheet_Quarterly
  const exp = await generateNamedExcelReport(pull, { ...baseOpts, reportType: 'expense_sheet_quarterly' });
  assert.equal(exp.summary.totalExpenses, 442000); // 230k Direct FMS + 80k Rent + 132k Salaries
  assert.deepEqual(exp.summary.quarterlyTotals, {
    Q1: 100000,
    Q2: 107000,
    Q3: 114000,
    Q4: 121000,
  });
  assert.ok(readXlsx(exp.buffer, 'Quarterly Expense Sheet').rows.length > 5);
});

test('educationalMode suffix subtraction prevents Q1/Q2 double-counting when Tally ignores 30th dates', async () => {
  const basePull = createSyntheticPull();
  const sumQuarterSlice = async (fromDate: string, toDate: string) => {
    const qRanges = [
      ['2025-04-01', '2025-06-30'],
      ['2025-07-01', '2025-09-30'],
      ['2025-10-01', '2025-12-31'],
      ['2026-01-01', '2026-03-31'],
    ];
    // Simulate Tally Educational mode: a toDate on day 30 falls back to 2026-03-31.
    const effectiveTo = toDate.endsWith('-30') ? '2026-03-31' : toDate;
    const totals = new Map<string, { ledger_name: string; group_name: string; is_revenue: boolean; opening_balance: number; closing_balance: number }>();
    for (const [qf, qt] of qRanges) {
      if (qf! < fromDate || qt! > effectiveTo) continue;
      const resp = await basePull('ledger-period-summary', new Map([['fromDate', qf], ['toDate', qt]]));
      for (const r of (resp.data ?? []) as any[]) {
        const cur = totals.get(r.ledger_name) ?? { ...r, closing_balance: 0 };
        cur.closing_balance += Number(r.closing_balance ?? 0);
        totals.set(r.ledger_name, cur);
      }
    }
    return { data: [...totals.values()] };
  };

  const eduPull: TallyPullFn = async (reportName, params) => {
    if (reportName === 'ledger-period-summary') {
      return sumQuarterSlice(String(params.get('fromDate')), String(params.get('toDate')));
    }
    return basePull(reportName, params);
  };

  const plEdu = await generateNamedExcelReport(eduPull, {
    company: 'Matrix3D Sandbox',
    financialYear: '2025-26',
    reportType: 'profit_and_loss',
    educationalMode: true,
  });

  const qSheet = readXlsx(plEdu.buffer, 'Quarterly Comparison');
  // Row index 4 (Row 5): Revenue from Operations -> Period Total (Col F = idx 5) must equal full FY revenue 1,380,000!
  assert.equal(qSheet.rows[4]!.cells[5], 1380000);
  // Quarterly Net Profit (Row 10 / idx 9) Period Total must equal 518,000!
  assert.equal(qSheet.rows[9]!.cells[5], 518000);
  const rec = readXlsx(plEdu.buffer, 'Reconciliation');
  assert.ok(rec.rows.some(r => r.cells[0] === 'Quarterly Revenue Sum vs Full Period' && r.cells[1] === 0 && r.cells[2] === 'OK'));
});
