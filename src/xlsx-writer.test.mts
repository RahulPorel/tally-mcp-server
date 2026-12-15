import assert from 'node:assert/strict';
import test from 'node:test';
import { readXlsx } from './spreadsheet.mjs';
import { buildExcelFromStructuredTable } from './reports/table-export.mjs';
import {
  buildWorkbookXlsx,
  normalizeSheetNames,
  sanitizeExcelText,
  toExcelSerialDate,
} from './xlsx-writer.mjs';

test('normalizeSheetNames enforces 31-char cap, invalid characters, and uniqueness', () => {
  const names = normalizeSheetNames([
    'M365 Profitability: Q1/Q2*Test [Sheet]?',
    'M365 Profitability: Q1/Q2*Test [Sheet]?',
    '',
  ]);
  assert.equal(names.length, 3);
  for (const n of names) {
    assert.ok(n.length > 0 && n.length <= 31, `length invalid: ${n}`);
    assert.doesNotMatch(n, /[\[\]:*?\/\\]/);
  }
  assert.notEqual(names[0]!.toLowerCase(), names[1]!.toLowerCase());
});

test('sanitizeExcelText neutralizes spreadsheet formula injection while leaving safe text intact', () => {
  for (const dangerous of ['=CMD|"/C calc"!A0', '+SUM(1,2)', '-1+1', '@SUM(A1)', '  =1+1', '\t=1', '\r=1']) {
    const out = sanitizeExcelText(dangerous);
    assert.ok(out.startsWith("'"), `expected leading apostrophe for ${JSON.stringify(dangerous)}, got ${JSON.stringify(out)}`);
  }
  assert.equal(sanitizeExcelText('Office Rent & Utilities'), 'Office Rent & Utilities');
  assert.equal(sanitizeExcelText(''), '');
});

test('toExcelSerialDate converts ISO and Date values accurately', () => {
  assert.equal(toExcelSerialDate('2025-04-01'), 45748);
  assert.equal(toExcelSerialDate(new Date(2025, 3, 1)), 45748);
  assert.equal(toExcelSerialDate('not-a-date'), null);
});

test('buildWorkbookXlsx produces valid multi-sheet .xlsx readable by readXlsx with cached formula values', () => {
  const buf = buildWorkbookXlsx([
    {
      name: 'Summary',
      freezeRow: 3,
      merges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 3 }],
      rows: [
        [{ type: 'string', value: 'Quarterly Report', style: 'title' }],
        [
          { type: 'string', value: 'Line', style: 'header' },
          { type: 'string', value: 'Q1', style: 'header' },
          { type: 'string', value: 'Q2', style: 'header' },
        ],
        [
          { type: 'string', value: '=1+1 hostile narration', style: 'text' },
          { type: 'number', value: 12500.5, style: 'currency' },
          { type: 'number', value: -2500.5, style: 'currency' },
        ],
        [
          { type: 'string', value: 'Total', style: 'labelTotal' },
          { type: 'formula', formula: 'B3+C3', value: 10000, style: 'currencyTotal' },
          { type: 'date', value: '2025-04-01', style: 'date' },
        ],
      ],
    },
    {
      name: 'Notes',
      rows: [[{ type: 'string', value: 'Reconciled', style: 'statusOk' }]],
    },
  ]);

  const parsedSummary = readXlsx(buf, 'Summary');
  assert.equal(parsedSummary.sheet, 'Summary');
  assert.deepEqual(parsedSummary.sheetNames, ['Summary', 'Notes']);
  assert.equal(parsedSummary.rows[2]!.cells[0], "'=1+1 hostile narration");
  assert.equal(parsedSummary.rows[2]!.cells[1], 12500.5);
  assert.equal(parsedSummary.rows[2]!.cells[2], -2500.5);
  assert.equal(parsedSummary.rows[3]!.cells[1], 10000);
  assert.equal(parsedSummary.rows[3]!.cells[2], 45748);

  const parsedNotes = readXlsx(buf, 'Notes');
  assert.equal(parsedNotes.rows[0]!.cells[0], 'Reconciled');
});

test('buildExcelFromStructuredTable generates data and metadata sheets with totals', () => {
  const wb = buildExcelFromStructuredTable({
    title: 'Trial Balance Sample',
    company: 'Matrix3D Sandbox',
    sourceRef: 't_abc123',
    table: {
      columns: [
        { name: 'ledger_name', type: 'string' },
        { name: 'closing_balance', type: 'number' },
        { name: 'as_of', type: 'date' },
      ],
      rows: [
        ['Cash-in-Hand', 50000, '2026-03-31'],
        ['HDFC Bank', 125000, '2026-03-31'],
      ],
    },
  });

  assert.deepEqual(wb.sheets, ['Report Data', 'Metadata']);
  const t = readXlsx(wb.buffer, 'Report Data');
  // Row 1 title, Row 2 subtitle, Row 3 blank, Row 4 header, Rows 5-6 data, Row 7 Total
  assert.equal(t.rows[3]!.cells[0], 'ledger_name');
  assert.equal(t.rows[4]!.cells[1], 50000);
  assert.equal(t.rows[6]!.cells[0], 'Total');
  assert.equal(t.rows[6]!.cells[1], 175000);
});

test('buildExcelFromStructuredTable renders Tally Dr/Cr format and Group Summary for Trial Balance tables', () => {
  const wb = buildExcelFromStructuredTable({
    title: 'Trial Balance',
    company: 'Sandbox Co',
    sourceRef: 't_tb1',
    table: {
      columns: [
        { name: 'ledger_name', type: 'string' },
        { name: 'group_name', type: 'string' },
        { name: 'opening_balance', type: 'number' },
        { name: 'net_debit', type: 'number' },
        { name: 'net_credit', type: 'number' },
        { name: 'closing_balance', type: 'number' },
      ],
      rows: [
        ['Cash', 'Cash-in-Hand', -10000, 50000, 15000, -45000],
        ['M365 Service Billing', 'Direct Incomes', 0, 0, 50000, 50000],
        ['Office Rent', 'Indirect Expenses', 0, 15000, 0, -15000],
        ['Profit & Loss A/c', '', 0, 0, 0, 35000],
        ['Share Capital', 'Capital Account', 10000, 0, 0, 10000],
      ],
    },
  });

  assert.deepEqual(wb.sheets, ['Report Data', 'Group Summary', 'Metadata']);
  assert.equal(wb.summary.openingDebitTotal, 10000);
  assert.equal(wb.summary.openingCreditTotal, 10000);
  assert.equal(wb.summary.closingDebitTotal, 60000);
  assert.equal(wb.summary.closingCreditTotal, 60000);
  const tb = readXlsx(wb.buffer, 'Report Data');
  assert.equal(tb.rows[3]!.cells[0], 'Particulars');
  assert.equal(tb.rows[3]!.cells[4], 'Transactions Debit');
  // Cash: Opening Debit 10k, Txn Debit 50k, Txn Credit 15k, Closing Debit 45k
  assert.equal(tb.rows[4]!.cells[0], 'Cash');
  assert.equal(tb.rows[4]!.cells[2], 10000);
  assert.equal(tb.rows[4]!.cells[4], 50000);
  assert.equal(tb.rows[4]!.cells[5], 15000);
  assert.equal(tb.rows[4]!.cells[6], 45000);
  assert.equal(tb.rows[4]!.cells[7], 0);
  // Totals balance cleanly (positive Debits == Credits, Profit & Loss A/c current net profit not double-counted)
  assert.equal(tb.rows[9]!.cells[0], 'Grand Total');
  assert.equal(tb.rows[9]!.cells[2], 10000);
  assert.equal(tb.rows[9]!.cells[3], 10000);
  assert.equal(tb.rows[9]!.cells[4], 65000);
  assert.equal(tb.rows[9]!.cells[5], 65000);
  assert.equal(tb.rows[9]!.cells[6], 60000);
  assert.equal(tb.rows[9]!.cells[7], 60000);
  assert.ok(readXlsx(wb.buffer, 'Group Summary').rows.length >= 10);
});
