// Zero-dependency PDF 1.4 workbook renderer using Node's built-in zlib.
//
// Converts any SheetSpec[] workbook (already formatted for Excel) into clean,
// multi-page landscape/portrait A4 vector PDF reports with WinAnsi-safe text
// formatting, Indian comma grouping, horizontal merges, vertical dividers, and
// repeated table headers across page breaks.

import zlib from 'node:zlib';
import type { CellInput, CellStyle, RowSpec, SheetMerge, SheetSpec } from './xlsx-writer.mjs';

export interface PdfWorkbookMeta {
  title?: string;
  company?: string;
  fromDate?: string;
  toDate?: string;
}

interface NormalizedCell {
  text: string;
  style: CellStyle;
  align: 'left' | 'right' | 'center';
}

const MAX_ROWS_PER_SHEET = 400;
const MAX_PDF_PAGES = 40;

const WINANSI_MAP = new Map<number, number>([
  [0x20ac, 0x80], // Euro
  [0x201a, 0x82],
  [0x0192, 0x83],
  [0x201e, 0x84],
  [0x2026, 0x85], // ellipsis
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02c6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8a],
  [0x2039, 0x8b],
  [0x0152, 0x8c],
  [0x017d, 0x8e],
  [0x2018, 0x91], // left single quote
  [0x2019, 0x92], // right single quote
  [0x201c, 0x93], // left double quote
  [0x201d, 0x94], // right double quote
  [0x2022, 0x95], // bullet
  [0x2013, 0x96], // en dash
  [0x2014, 0x97], // em dash
  [0x02dc, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9a],
  [0x203a, 0x9b],
  [0x0153, 0x9c],
  [0x017e, 0x9e],
  [0x0178, 0x9f],
]);

function normalizeTextForPdf(raw: string): string {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/₹/g, 'Rs. ')
    .replace(/\u00a0/g, ' ')
    .replace(/✅/g, '[OK]')
    .replace(/⚠️?/g, '[!]')
    .replace(/ℹ️?/g, '[i]')
    .replace(/\s{2,}/g, ' ')
    .trimEnd();
}

function pdfLiteralBytes(raw: string): Buffer {
  const clean = normalizeTextForPdf(raw);
  const bytes: number[] = [0x28]; // '('
  for (let i = 0; i < clean.length; i++) {
    const code = clean.codePointAt(i) ?? 0x3f;
    if (code > 0xffff) i++; // skip surrogate tail

    let b: number;
    if (code >= 0x20 && code <= 0x7e) {
      b = code;
    } else if (code >= 0xa0 && code <= 0xff) {
      b = code;
    } else {
      b = WINANSI_MAP.get(code) ?? 0x3f; // '?'
    }

    if (b === 0x28 || b === 0x29 || b === 0x5c) {
      bytes.push(0x5c, b);
    } else {
      bytes.push(b);
    }
  }
  bytes.push(0x29); // ')'
  return Buffer.from(bytes);
}

// Conservative average Helvetica width table (in fraction of fontSize) for reliable column scaling & wrapping.
function estimateTextWidth(text: string, fontSize: number, bold: boolean): number {
  const clean = normalizeTextForPdf(text);
  let factor = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === 'i' || ch === 'l' || ch === 'I' || ch === '.' || ch === ',' || ch === ':' || ch === ' ') {
      factor += 0.28;
    } else if (ch >= '0' && ch <= '9') {
      factor += 0.56;
    } else if (ch === 'W' || ch === 'M' || ch === 'm' || ch === 'w' || ch === '%') {
      factor += 0.84;
    } else if (ch >= 'A' && ch <= 'Z') {
      factor += 0.68;
    } else {
      factor += 0.53;
    }
  }
  return factor * fontSize * (bold ? 1.07 : 1.0);
}

function wrapText(text: string, maxWidthPt: number, fontSize: number, bold: boolean): string[] {
  const clean = normalizeTextForPdf(text);
  if (!clean) return [''];
  if (estimateTextWidth(clean, fontSize, bold) <= maxWidthPt) return [clean];

  const words = clean.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  const pushHard = (word: string) => {
    let chunk = '';
    for (const ch of word) {
      if (chunk && estimateTextWidth(chunk + ch, fontSize, bold) > maxWidthPt) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk += ch;
      }
    }
    if (chunk) current = chunk;
  };

  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (estimateTextWidth(candidate, fontSize, bold) <= maxWidthPt) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (estimateTextWidth(w, fontSize, bold) <= maxWidthPt) {
        current = w;
      } else {
        current = '';
        pushHard(w);
      }
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

function formatIndianNumber(val: number, decimals: number = 2): string {
  if (!Number.isFinite(val)) return '0.00';
  const neg = val < -0.000001;
  const absVal = Math.abs(val);
  const fixed = absVal.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return neg ? `-${fixed}` : fixed;
}

function isCurrencyStyle(style: CellStyle): boolean {
  return style.includes('currency') || style.includes('Currency');
}

function isPercentStyle(style: CellStyle): boolean {
  return style.startsWith('percent');
}

function isIntegerStyle(style: CellStyle): boolean {
  return style.startsWith('integer');
}

function isBoldStyle(style: CellStyle): boolean {
  return (
    style === 'title' ||
    style === 'section' ||
    style === 'header' ||
    style === 'dividerHeader' ||
    style === 'dividerSection' ||
    style === 'textBold' ||
    style === 'currencyBold' ||
    style === 'dividerCurrencyBold' ||
    style === 'labelSubtotal' ||
    style === 'currencySubtotal' ||
    style === 'percentSubtotal' ||
    style === 'dividerCurrencySubtotal' ||
    style === 'labelTotal' ||
    style === 'currencyTotal' ||
    style === 'percentTotal' ||
    style === 'integerTotal' ||
    style === 'dividerCurrencyTotal' ||
    style === 'statusOk' ||
    style === 'statusWarn'
  );
}

function normalizeCell(cell: CellInput): NormalizedCell {
  if (cell === null || cell === undefined) {
    return { text: '', style: 'default', align: 'left' };
  }
  if (typeof cell === 'string') {
    return { text: cell, style: 'text', align: 'left' };
  }
  if (typeof cell === 'number') {
    return { text: formatIndianNumber(cell, Number.isInteger(cell) ? 0 : 2), style: 'currency', align: 'right' };
  }
  if (typeof cell === 'boolean') {
    return { text: cell ? 'Yes' : 'No', style: 'text', align: 'center' };
  }
  if (cell instanceof Date) {
    return { text: cell.toISOString().slice(0, 10), style: 'date', align: 'center' };
  }

  const style: CellStyle = cell.style ?? 'default';
  if (cell.type === 'string') {
    const isHeaderCenter = style === 'header' || style === 'dividerHeader' || style === 'statusOk' || style === 'statusWarn';
    return { text: cell.value, style, align: isHeaderCenter ? 'center' : 'left' };
  }
  if (cell.type === 'boolean') {
    return { text: cell.value ? 'Yes' : 'No', style, align: 'center' };
  }
  if (cell.type === 'date') {
    const iso = cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : String(cell.value).slice(0, 10);
    return { text: iso, style, align: 'center' };
  }
  if (cell.type === 'number') {
    if (isPercentStyle(style)) {
      return { text: `${(cell.value * 100).toFixed(2)}%`, style, align: 'right' };
    }
    if (isIntegerStyle(style)) {
      return { text: Math.round(cell.value).toLocaleString('en-IN'), style, align: 'right' };
    }
    return { text: formatIndianNumber(cell.value, 2), style, align: 'right' };
  }
  // formula cell — use precomputed cached value.
  const val = cell.value;
  if (typeof val === 'number') {
    if (isPercentStyle(style)) return { text: `${(val * 100).toFixed(2)}%`, style, align: 'right' };
    if (isIntegerStyle(style)) return { text: Math.round(val).toLocaleString('en-IN'), style, align: 'right' };
    return { text: formatIndianNumber(val, 2), style, align: 'right' };
  }
  return { text: val !== undefined ? String(val) : '', style, align: isCurrencyStyle(style) ? 'right' : 'left' };
}

function getRowCells(row: CellInput[] | RowSpec): CellInput[] {
  return Array.isArray(row) ? row : row.cells;
}

function rgbFillForStyle(style: CellStyle): [number, number, number] | null {
  switch (style) {
    case 'header':
    case 'dividerHeader':
      return [0.122, 0.306, 0.475]; // #1F4E79
    case 'section':
    case 'dividerSection':
      return [0.851, 0.882, 0.949]; // #D9E1F2
    case 'textZebra':
    case 'currencyZebra':
      return [0.973, 0.980, 0.988]; // #F8FAFC
    case 'labelSubtotal':
    case 'currencySubtotal':
    case 'percentSubtotal':
    case 'dividerCurrencySubtotal':
      return [0.933, 0.949, 0.965]; // #EEF2F6
    case 'labelTotal':
    case 'currencyTotal':
    case 'percentTotal':
    case 'integerTotal':
    case 'dividerCurrencyTotal':
      return [0.886, 0.910, 0.941]; // #E2E8F0
    case 'statusOk':
      return [0.863, 0.988, 0.906]; // #DCFCE7
    case 'statusWarn':
      return [0.996, 0.953, 0.780]; // #FEF3C7
    default:
      return null;
  }
}

function rgbTextForStyle(style: CellStyle): [number, number, number] {
  switch (style) {
    case 'title':
      return [0.122, 0.306, 0.475];
    case 'subtitle':
    case 'textMuted':
      return [0.392, 0.455, 0.545];
    case 'section':
    case 'dividerSection':
      return [0.122, 0.220, 0.392];
    case 'header':
    case 'dividerHeader':
      return [1, 1, 1];
    case 'currencyNegRed':
      return [0.725, 0.110, 0.110];
    case 'statusOk':
      return [0.086, 0.396, 0.204];
    case 'statusWarn':
      return [0.573, 0.251, 0.055];
    default:
      return [0.118, 0.161, 0.231];
  }
}

function computeColWidthsPt(sheet: SheetSpec, rowsNorm: NormalizedCell[][], colCount: number, usableWidth: number): number[] {
  const weights: number[] = Array(colCount).fill(48);
  if (sheet.colWidths && sheet.colWidths.length > 0) {
    for (let c = 0; c < colCount; c++) {
      const explicit = sheet.colWidths[c];
      if (typeof explicit === 'number' && explicit > 0) {
        weights[c] = Math.max(18, explicit * 5.6);
      }
    }
  } else {
    const mergeMap = new Map<string, SheetMerge>();
    for (const m of sheet.merges ?? []) {
      if (m.startRow === m.endRow) {
        mergeMap.set(`${m.startRow}:${m.startCol}`, m);
      }
    }
    rowsNorm.forEach((row, rIdx) => {
      const r1 = rIdx + 1;
      for (let c = 0; c < row.length && c < colCount; c++) {
        if (mergeMap.has(`${r1}:${c + 1}`)) continue;
        const cell = row[c]!;
        const w = estimateTextWidth(cell.text, 8.5, isBoldStyle(cell.style)) + 12;
        if (w > weights[c]!) weights[c] = Math.min(240, w);
      }
    });
  }

  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  return weights.map(w => (w / sum) * usableWidth);
}

class PdfCanvasPage {
  readonly width: number;
  readonly height: number;
  private readonly ops: Buffer[] = [];

  constructor(landscape: boolean) {
    this.width = landscape ? 841.89 : 595.28;
    this.height = landscape ? 595.28 : 841.89;
  }

  rectFill(x: number, yBottom: number, w: number, h: number, rgb: [number, number, number]): void {
    this.ops.push(Buffer.from(
      `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} rg ${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f\n`,
      'ascii',
    ));
  }

  line(x1: number, y1: number, x2: number, y2: number, lineWidth: number, rgb: [number, number, number]): void {
    this.ops.push(Buffer.from(
      `${lineWidth.toFixed(2)} w ${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S\n`,
      'ascii',
    ));
  }

  text(x: number, yBaseline: number, raw: string, fontSize: number, bold: boolean, rgb: [number, number, number]): void {
    const fontName = bold ? '/F2' : '/F1';
    this.ops.push(Buffer.concat([
      Buffer.from(`BT ${fontName} ${fontSize.toFixed(2)} Tf ${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} rg 1 0 0 1 ${x.toFixed(2)} ${yBaseline.toFixed(2)} Tm `, 'ascii'),
      pdfLiteralBytes(raw),
      Buffer.from(' Tj ET\n', 'ascii'),
    ]));
  }

  toCompressedStream(): Buffer {
    return zlib.deflateSync(Buffer.concat(this.ops));
  }
}

export function buildWorkbookPdf(sheets: SheetSpec[], meta: PdfWorkbookMeta = {}): Buffer {
  const safeSheets: SheetSpec[] = sheets.length > 0
    ? sheets
    : [{ name: meta.title || 'Report', rows: [[meta.title || 'Tally Report'], [meta.company || '']] }];

  const pages: Array<{ canvas: PdfCanvasPage; sheetName: string }> = [];

  for (const sheet of safeSheets) {
    if (pages.length >= MAX_PDF_PAGES) break;

    const rawRows = sheet.rows.map(getRowCells);
    const truncated = rawRows.length > MAX_ROWS_PER_SHEET;
    const boundedRaw = truncated ? rawRows.slice(0, MAX_ROWS_PER_SHEET) : rawRows;
    if (truncated) {
      boundedRaw.push([
        {
          type: 'string',
          value: `... showing first ${MAX_ROWS_PER_SHEET} of ${rawRows.length} rows in PDF preview (download the .xlsx workbook for all rows).`,
          style: 'textMuted',
        },
      ]);
    }

    const colCount = Math.max(1, boundedRaw.reduce((m, r) => Math.max(m, r.length), 1));
    const rowsNorm = boundedRaw.map(r => r.map(normalizeCell));

    const landscape = sheet.landscape === false ? false : (colCount > 4 || sheet.landscape === true);
    const marginX = 28;
    const topMargin = 46;
    const bottomMargin = 34;

    const newPage = (): PdfCanvasPage => {
      const p = new PdfCanvasPage(landscape);
      pages.push({ canvas: p, sheetName: sheet.name });
      return p;
    };

    let page = newPage();
    const usableWidth = page.width - marginX * 2;
    const colWidthsPt = computeColWidthsPt(sheet, rowsNorm, colCount, usableWidth);

    // Precompute row horizontal merge lookups (startCol -> span).
    const mergeByRow = new Map<number, Map<number, number>>();
    for (const m of sheet.merges ?? []) {
      if (m.startRow !== m.endRow || m.endCol <= m.startCol) continue;
      let rowMap = mergeByRow.get(m.startRow - 1);
      if (!rowMap) {
        rowMap = new Map();
        mergeByRow.set(m.startRow - 1, rowMap);
      }
      rowMap.set(m.startCol - 1, Math.min(colCount - (m.startCol - 1), m.endCol - m.startCol + 1));
    }

    // Identify primary header row index to repeat cleanly on page continuations.
    const headerRowIdx = rowsNorm.findIndex((r, idx) =>
      idx <= 8 && r.some(c => c.style === 'header' || c.style === 'dividerHeader'),
    );

    let yTop = page.height - topMargin;

    const drawRow = (rIdx: number, targetPage: PdfCanvasPage): void => {
      const row = rowsNorm[rIdx]!;
      const rowMerges = mergeByRow.get(rIdx);

      // Measure required row height across visible cells.
      interface PreparedCell {
        cStart: number;
        x: number;
        w: number;
        cell: NormalizedCell;
        lines: string[];
        fontSize: number;
        bold: boolean;
      }
      const prepared: PreparedCell[] = [];
      let maxLines = 1;
      let rowStyleHint: CellStyle = 'default';

      let xCursor = marginX;
      for (let c = 0; c < colCount; c++) {
        const span = rowMerges?.get(c) ?? 1;
        let spanW = 0;
        for (let k = 0; k < span && c + k < colCount; k++) {
          spanW += colWidthsPt[c + k]!;
        }
        const cell = row[c] ?? { text: '', style: 'default', align: 'left' };
        if (cell.style !== 'default' && rowStyleHint === 'default') rowStyleHint = cell.style;
        const bold = isBoldStyle(cell.style);
        let fontSize = cell.style === 'title' ? 12.5 : (cell.style === 'subtitle' ? 8.2 : 8.0);
        const padX = cell.style === 'textIndent' ? 14 : 4.5;
        const innerW = Math.max(12, spanW - padX - 4.5);

        // Numeric / short cells stay on a single line cleanly by scaling font size slightly if needed.
        let lines: string[];
        if (cell.align === 'right' || isIntegerStyle(cell.style) || isPercentStyle(cell.style)) {
          while (fontSize > 6.5 && estimateTextWidth(cell.text, fontSize, bold) > innerW) {
            fontSize -= 0.4;
          }
          lines = [normalizeTextForPdf(cell.text)];
        } else {
          lines = wrapText(cell.text, innerW, fontSize, bold);
        }

        if (lines.length > maxLines) maxLines = lines.length;
        prepared.push({ cStart: c, x: xCursor, w: spanW, cell, lines, fontSize, bold });
        xCursor += spanW;
        if (span > 1) c += span - 1;
      }

      const isBlankRow = prepared.every(p => !p.cell.text.trim() && !rgbFillForStyle(p.cell.style));
      const rowHeight = isBlankRow
        ? 8
        : (rowStyleHint === 'title' ? 18 : 13.2) + Math.max(0, maxLines - 1) * 10.0;

      if (yTop - rowHeight < bottomMargin) {
        if (pages.length >= MAX_PDF_PAGES) return;
        targetPage = newPage();
        page = targetPage;
        yTop = page.height - topMargin;
        if (headerRowIdx >= 0 && rIdx > headerRowIdx) {
          drawRow(headerRowIdx, page);
        }
      }

      const yBottom = yTop - rowHeight;

      for (const item of prepared) {
        const { x, w, cell, lines, fontSize, bold } = item;
        const fill = rgbFillForStyle(cell.style);
        if (fill) {
          targetPage.rectFill(x, yBottom, w, rowHeight, fill);
        }

        // Subtle borders, totals rules, and Tally T-account center dividers.
        if (cell.style.startsWith('divider')) {
          targetPage.line(x, yBottom, x, yTop, 1.0, [0.122, 0.306, 0.475]);
        }
        if (cell.style.includes('Subtotal')) {
          targetPage.line(x, yTop, x + w, yTop, 0.6, [0.580, 0.639, 0.722]);
          targetPage.line(x, yBottom, x + w, yBottom, 0.6, [0.580, 0.639, 0.722]);
        } else if (cell.style.includes('Total')) {
          targetPage.line(x, yTop, x + w, yTop, 0.8, [0.118, 0.161, 0.231]);
          targetPage.line(x, yBottom, x + w, yBottom, 1.1, [0.118, 0.161, 0.231]);
        } else if (!isBlankRow && cell.style !== 'title' && cell.style !== 'subtitle' && cell.style !== 'section' && cell.style !== 'dividerSection') {
          targetPage.line(x, yBottom, x + w, yBottom, 0.25, [0.886, 0.910, 0.941]);
        }

        if (cell.style === 'title') {
          targetPage.line(x, yBottom + 1, x + w, yBottom + 1, 1.1, [0.122, 0.306, 0.475]);
        }

        const rgb = rgbTextForStyle(cell.style);
        const padLeft = cell.style === 'textIndent' ? 13 : 4.5;
        let baselineY = yTop - (rowStyleHint === 'title' ? 13.5 : 10.0);

        for (const ln of lines) {
          if (!ln) {
            baselineY -= 10.0;
            continue;
          }
          const txtW = estimateTextWidth(ln, fontSize, bold);
          let tx = x + padLeft;
          if (cell.align === 'right') {
            tx = Math.max(x + 2, x + w - 4.5 - txtW);
          } else if (cell.align === 'center') {
            tx = Math.max(x + 2, x + (w - txtW) / 2);
          }
          targetPage.text(tx, baselineY, ln, fontSize, bold, rgb);
          baselineY -= 10.0;
        }
      }

      yTop = yBottom;
    };

    for (let rIdx = 0; rIdx < rowsNorm.length; rIdx++) {
      if (pages.length >= MAX_PDF_PAGES && yTop - 16 < bottomMargin) break;
      drawRow(rIdx, page);
    }
  }

  // Stamp running header & footer across every page with total page count.
  const totalPages = pages.length;
  const headerBrand = meta.company
    ? `${meta.company}  |  Matrix3D Tally Insights`
    : 'Matrix3D Tally Insights';
  const generatedLabel = `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC  |  Amounts in INR (Rs.)`;

  pages.forEach(({ canvas, sheetName }, idx) => {
    const marginX = 28;
    const headerY = canvas.height - 26;
    canvas.line(marginX, headerY - 6, canvas.width - marginX, headerY - 6, 0.75, [0.122, 0.306, 0.475]);
    canvas.text(marginX, headerY, `${sheetName}`, 9, true, [0.122, 0.306, 0.475]);
    const brandW = estimateTextWidth(headerBrand, 8, false);
    canvas.text(Math.max(marginX + 120, canvas.width - marginX - brandW), headerY, headerBrand, 8, false, [0.392, 0.455, 0.545]);

    const footerY = 18;
    canvas.line(marginX, footerY + 10, canvas.width - marginX, footerY + 10, 0.4, [0.80, 0.84, 0.89]);
    canvas.text(marginX, footerY, generatedLabel, 7.5, false, [0.392, 0.455, 0.545]);
    const pageLabel = `Page ${idx + 1} of ${totalPages}`;
    const pageW = estimateTextWidth(pageLabel, 7.5, true);
    canvas.text(canvas.width - marginX - pageW, footerY, pageLabel, 7.5, true, [0.278, 0.333, 0.412]);
  });

  // Assemble valid PDF 1.4 byte stream with exact xref offsets.
  const objects: Buffer[] = [];
  // Obj 1 = Catalog, Obj 2 = Pages, Obj 3 = Helvetica, Obj 4 = Helvetica-Bold.
  const pageObjNums: number[] = [];
  let nextObjNum = 5;
  const pageObjects: Array<{ pageNum: number; streamNum: number; canvas: PdfCanvasPage; compressed: Buffer }> = [];
  for (const { canvas } of pages) {
    const pageNum = nextObjNum++;
    const streamNum = nextObjNum++;
    pageObjNums.push(pageNum);
    pageObjects.push({ pageNum, streamNum, canvas, compressed: canvas.toCompressedStream() });
  }

  objects[1] = Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii');
  objects[2] = Buffer.from(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`,
    'ascii',
  );
  objects[3] = Buffer.from(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    'ascii',
  );
  objects[4] = Buffer.from(
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    'ascii',
  );

  for (const po of pageObjects) {
    objects[po.pageNum] = Buffer.from(
      `${po.pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${po.canvas.width.toFixed(2)} ${po.canvas.height.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${po.streamNum} 0 R >>\nendobj\n`,
      'ascii',
    );
    objects[po.streamNum] = Buffer.concat([
      Buffer.from(`${po.streamNum} 0 obj\n<< /Length ${po.compressed.length} /Filter /FlateDecode >>\nstream\n`, 'ascii'),
      po.compressed,
      Buffer.from('\nendstream\nendobj\n', 'ascii'),
    ]);
  }

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'binary')];
  let offset = parts[0]!.length;
  const offsets: number[] = [0];

  for (let n = 1; n < nextObjNum; n++) {
    offsets[n] = offset;
    const buf = objects[n]!;
    parts.push(buf);
    offset += buf.length;
  }

  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${nextObjNum}\n0000000000 65535 f \n`];
  for (let n = 1; n < nextObjNum; n++) {
    xrefLines.push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${nextObjNum} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  parts.push(Buffer.from(xrefLines.join(''), 'ascii'));

  return Buffer.concat(parts);
}
