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

export function buildExcelFromStructuredTable(opts: {
  title: string;
  company: string;
  sourceRef: string;
  table: StructuredTableResult;
  now?: Date;
}): GeneratedWorkbook {
  const now = opts.now ?? new Date();
  const cols = opts.table.columns;
  const colCount = Math.max(1, cols.length);
  const warnings: string[] = [];
  if (opts.table.truncated) {
    warnings.push(`Export truncated at ${opts.table.rows.length} rows.`);
  }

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

  rows.push(cols.map(c => ({ type: 'string' as const, value: c.name, style: 'header' as const })));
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
    summary: {
      rowCount: opts.table.rows.length,
      columnCount: colCount,
      columns: cols.map(c => c.name),
    },
    warnings,
  };
}
