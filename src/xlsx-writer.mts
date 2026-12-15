// Zero-dependency OOXML (.xlsx) workbook writer using Node's built-in zlib.
//
// Produces formatted multi-sheet Excel workbooks (styles, Indian currency & percentage formats,
// frozen header panes, auto-filters, merged title banners, auto-fitted column widths, and real
// Excel formulas with cached values) with strict formula-injection sanitization on untrusted text.

import zlib from 'node:zlib';

export type CellStyle =
  | 'default'
  | 'title'
  | 'subtitle'
  | 'section'
  | 'header'
  | 'text'
  | 'textBold'
  | 'textIndent'
  | 'textMuted'
  | 'textZebra'
  | 'currency'
  | 'currencyBold'
  | 'currencyZebra'
  | 'currencyNegRed'
  | 'currencySubtotal'
  | 'currencyTotal'
  | 'labelSubtotal'
  | 'labelTotal'
  | 'integer'
  | 'integerTotal'
  | 'percent'
  | 'percentSubtotal'
  | 'percentTotal'
  | 'date'
  | 'statusOk'
  | 'statusWarn'
  | 'dividerHeader'
  | 'dividerSection'
  | 'dividerText'
  | 'dividerCurrency'
  | 'dividerCurrencyBold'
  | 'dividerCurrencySubtotal'
  | 'dividerCurrencyTotal';

export type CellInput =
  | string
  | number
  | boolean
  | Date
  | null
  | undefined
  | {
      type: 'string';
      value: string;
      style?: CellStyle;
    }
  | {
      type: 'number';
      value: number;
      style?: CellStyle;
    }
  | {
      type: 'date';
      value: Date | string;
      style?: CellStyle;
    }
  | {
      type: 'boolean';
      value: boolean;
      style?: CellStyle;
    }
  | {
      type: 'formula';
      formula: string;
      value?: number | string;
      style?: CellStyle;
    };

export interface RowSpec {
  cells: CellInput[];
  height?: number;
}

export interface SheetMerge {
  startRow: number; // 1-based
  startCol: number; // 1-based
  endRow: number;   // 1-based
  endCol: number;   // 1-based
}

export interface SheetSpec {
  name: string;
  rows: (CellInput[] | RowSpec)[];
  freezeRow?: number;        // Number of top rows to freeze (e.g. 5 freezes rows 1..5)
  freezeCol?: number;        // Number of left columns to freeze
  autoFilter?: { startRow: number; startCol: number; endRow: number; endCol: number };
  merges?: SheetMerge[];
  colWidths?: number[];      // Explicit widths (1-based index order)
  landscape?: boolean;
}

const STYLE_INDEX: Record<CellStyle, number> = {
  default: 0,
  title: 1,
  subtitle: 2,
  section: 3,
  header: 4,
  text: 5,
  textBold: 6,
  textMuted: 7,
  textZebra: 8,
  currency: 9,
  currencyZebra: 10,
  currencyNegRed: 11,
  currencySubtotal: 12,
  currencyTotal: 13,
  labelSubtotal: 14,
  labelTotal: 15,
  integer: 16,
  integerTotal: 17,
  percent: 18,
  percentSubtotal: 19,
  percentTotal: 20,
  date: 21,
  statusOk: 22,
  statusWarn: 23,
  textIndent: 24,
  currencyBold: 25,
  dividerHeader: 26,
  dividerSection: 27,
  dividerText: 28,
  dividerCurrency: 29,
  dividerCurrencyBold: 30,
  dividerCurrencySubtotal: 31,
  dividerCurrencyTotal: 32,
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// 1980-01-01 00:00:00 DOS fixed timestamp for reproducible archive bytes.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

function buildZip(entries: Array<{ name: string; data: string | Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? deflated : raw;
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/** Strips XML 1.0 illegal control characters while preserving tab, LF, CR. */
function stripIllegalXmlChars(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function escapeXml(s: string): string {
  return stripIllegalXmlChars(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Neutralizes spreadsheet formula injection on untrusted text values (OWASP guidance).
 * Leading '=', '+', '-', '@', tab, or CR (including after leading whitespace) are prefixed with
 * an apostrophe so Excel, LibreOffice, and Google Sheets treat them strictly as literal text.
 */
export function sanitizeExcelText(raw: string): string {
  const clean = stripIllegalXmlChars(String(raw ?? ''));
  if (clean.length === 0) return '';
  const trimmedStart = clean.trimStart();
  if (/^[=+\-@\t\r]/.test(clean) || /^[=+\-@]/.test(trimmedStart)) {
    return `'${clean}`;
  }
  return clean;
}

/** Converts 1-based column number to Excel column letters (1 -> A, 27 -> AA). */
export function colLetters(col1Based: number): string {
  let s = '';
  let n = col1Based;
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function cellRef(row1Based: number, col1Based: number): string {
  return `${colLetters(col1Based)}${row1Based}`;
}

/** Sanitizes and deduplicates Excel sheet names (<= 31 chars, no [ ] : * ? / \). */
export function normalizeSheetNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw, idx) => {
    let base = stripIllegalXmlChars(raw || `Sheet${idx + 1}`)
      .replace(/[\[\]:*?\/\\]/g, ' ')
      .replace(/^'+|'+$/g, '')
      .trim() || `Sheet${idx + 1}`;
    base = base.slice(0, 31).trim() || `Sheet${idx + 1}`;
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      const suffix = ` (${n++})`;
      candidate = `${base.slice(0, Math.max(1, 31 - suffix.length)).trim()}${suffix}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/** Converts a Date or YYYY-MM-DD string to Excel 1900 serial date (days since 1899-12-30). */
export function toExcelSerialDate(input: Date | string): number | null {
  let y: number;
  let m: number;
  let d: number;
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    y = input.getFullYear();
    m = input.getMonth();
    d = input.getDate();
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(input).trim());
    if (!match) return null;
    y = Number(match[1]);
    m = Number(match[2]) - 1;
    d = Number(match[3]);
  }
  const utc = Date.UTC(y, m, d);
  const epoch = Date.UTC(1899, 11, 30);
  const serial = Math.round((utc - epoch) / 86400000);
  return serial > 0 ? serial : null;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="5">
    <numFmt numFmtId="164" formatCode="#,##,##0.00;(#,##,##0.00);&quot;-&quot;"/>
    <numFmt numFmtId="165" formatCode="#,##,##0;(#,##,##0);&quot;-&quot;"/>
    <numFmt numFmtId="166" formatCode="0.0%"/>
    <numFmt numFmtId="167" formatCode="yyyy-mm-dd"/>
    <numFmt numFmtId="168" formatCode="#,##,##0.00;[Red](#,##,##0.00);&quot;-&quot;"/>
  </numFmts>
  <fonts count="8">
    <font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><i/><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF1F4E79"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><sz val="9"/><color rgb="FF64748B"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF375623"/><name val="Calibri"/></font>
  </fonts>
  <fills count="10">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEDF2F8"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF2F5597"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE9EDF4"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2EFDA"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/></patternFill></fill>
  </fills>
  <borders count="7">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>
    <border><left/><right/><top style="thin"><color rgb="FF64748B"/></top><bottom style="thin"><color rgb="FF64748B"/></bottom><diagonal/></border>
    <border><left/><right/><top style="thin"><color rgb="FF1F4E79"/></top><bottom style="double"><color rgb="FF1F4E79"/></bottom><diagonal/></border>
    <border><left/><right style="medium"><color rgb="FF64748B"/></right><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>
    <border><left/><right style="medium"><color rgb="FF64748B"/></right><top style="thin"><color rgb="FF64748B"/></top><bottom style="thin"><color rgb="FF64748B"/></bottom><diagonal/></border>
    <border><left/><right style="medium"><color rgb="FF64748B"/></right><top style="thin"><color rgb="FF1F4E79"/></top><bottom style="double"><color rgb="FF1F4E79"/></bottom><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="33">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="6" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="0" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="5" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="5" fillId="4" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="0" fontId="5" fillId="7" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="5" fillId="4" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="165" fontId="5" fillId="4" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="166" fontId="5" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="166" fontId="5" fillId="4" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="center"/></xf>
    <xf numFmtId="0" fontId="7" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="9" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left" indent="1"/></xf>
    <xf numFmtId="164" fontId="5" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="4" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="left"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="4" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="5" fillId="0" borderId="4" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="5" fillId="7" borderId="5" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
    <xf numFmtId="164" fontId="5" fillId="4" borderId="6" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" horizontal="right"/></xf>
  </cellXfs>
</styleSheet>`;
}

export function buildWorkbookXlsx(sheets: SheetSpec[]): Buffer {
  if (sheets.length === 0) {
    throw new Error('Cannot build an Excel workbook with zero sheets.');
  }

  const sheetNames = normalizeSheetNames(sheets.map(s => s.name));
  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();

  const internString = (raw: string): number => {
    const safe = sanitizeExcelText(raw);
    const existing = sharedIndex.get(safe);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(safe);
    sharedIndex.set(safe, idx);
    return idx;
  };

  const sheetXmlParts = sheets.map((sheet) => {
    const normalizedRows: RowSpec[] = sheet.rows.map(r => Array.isArray(r) ? { cells: r } : r);
    const colCharLens: number[] = [];
    const mergeCoveredCols = new Set<string>();
    for (const m of sheet.merges ?? []) {
      for (let r = m.startRow; r <= m.endRow; r++) {
        for (let c = m.startCol; c <= m.endCol; c++) {
          if (r === m.startRow && c === m.startCol) continue;
          mergeCoveredCols.add(`${r}:${c}`);
        }
      }
    }

    const rowXml = normalizedRows.map((rowSpec, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml: string[] = [];
      rowSpec.cells.forEach((cell, cIdx) => {
        const colNum = cIdx + 1;
        if (cell === null || cell === undefined) return;
        const ref = cellRef(rowNum, colNum);
        const trackLen = (len: number) => {
          if (mergeCoveredCols.has(`${rowNum}:${colNum}`)) return;
          if ((sheet.merges ?? []).some(m => m.startRow === rowNum && m.startCol === colNum && m.endCol > m.startCol)) return;
          colCharLens[cIdx] = Math.max(colCharLens[cIdx] ?? 10, len);
        };

        const styleAttr = (style?: CellStyle) => style && style !== 'default' ? ` s="${STYLE_INDEX[style]}"` : '';

        if (typeof cell === 'string') {
          const sIdx = internString(cell);
          trackLen(Math.min(44, cell.length + 3));
          cellsXml.push(`<c r="${ref}" t="s"${styleAttr('text')}><v>${sIdx}</v></c>`);
          return;
        }
        if (typeof cell === 'number') {
          const val = Number.isFinite(cell) ? cell : 0;
          trackLen(14);
          cellsXml.push(`<c r="${ref}"${styleAttr('currency')}><v>${val}</v></c>`);
          return;
        }
        if (typeof cell === 'boolean') {
          trackLen(8);
          cellsXml.push(`<c r="${ref}" t="b"${styleAttr('text')}><v>${cell ? 1 : 0}</v></c>`);
          return;
        }
        if (cell instanceof Date) {
          const serial = toExcelSerialDate(cell);
          if (serial !== null) {
            trackLen(13);
            cellsXml.push(`<c r="${ref}"${styleAttr('date')}><v>${serial}</v></c>`);
          } else {
            const sIdx = internString(cell.toISOString().slice(0, 10));
            trackLen(13);
            cellsXml.push(`<c r="${ref}" t="s"${styleAttr('text')}><v>${sIdx}</v></c>`);
          }
          return;
        }
        if (cell.type === 'string') {
          const sIdx = internString(cell.value);
          trackLen(Math.min(44, cell.value.length + 3));
          cellsXml.push(`<c r="${ref}" t="s"${styleAttr(cell.style ?? 'text')}><v>${sIdx}</v></c>`);
          return;
        }
        if (cell.type === 'number') {
          const val = Number.isFinite(cell.value) ? cell.value : 0;
          trackLen(cell.style === 'percent' || cell.style === 'percentSubtotal' || cell.style === 'percentTotal' ? 10 : 15);
          cellsXml.push(`<c r="${ref}"${styleAttr(cell.style ?? 'currency')}><v>${val}</v></c>`);
          return;
        }
        if (cell.type === 'boolean') {
          trackLen(8);
          cellsXml.push(`<c r="${ref}" t="b"${styleAttr(cell.style ?? 'text')}><v>${cell.value ? 1 : 0}</v></c>`);
          return;
        }
        if (cell.type === 'date') {
          const serial = toExcelSerialDate(cell.value);
          if (serial !== null) {
            trackLen(13);
            cellsXml.push(`<c r="${ref}"${styleAttr(cell.style ?? 'date')}><v>${serial}</v></c>`);
          } else {
            const sIdx = internString(String(cell.value));
            trackLen(13);
            cellsXml.push(`<c r="${ref}" t="s"${styleAttr(cell.style ?? 'text')}><v>${sIdx}</v></c>`);
          }
          return;
        }
        if (cell.type === 'formula') {
          const fClean = stripIllegalXmlChars(cell.formula).replace(/^=/, '');
          trackLen(15);
          if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
            cellsXml.push(`<c r="${ref}"${styleAttr(cell.style ?? 'currency')}><f>${escapeXml(fClean)}</f><v>${cell.value}</v></c>`);
          } else if (typeof cell.value === 'string') {
            cellsXml.push(`<c r="${ref}" t="str"${styleAttr(cell.style ?? 'text')}><f>${escapeXml(fClean)}</f><v>${escapeXml(sanitizeExcelText(cell.value))}</v></c>`);
          } else {
            cellsXml.push(`<c r="${ref}"${styleAttr(cell.style ?? 'currency')}><f>${escapeXml(fClean)}</f></c>`);
          }
        }
      });

      const ht = rowSpec.height ? ` ht="${rowSpec.height}" customHeight="1"` : '';
      return `<row r="${rowNum}"${ht}>${cellsXml.join('')}</row>`;
    }).join('');

    const maxCols = Math.max(1, colCharLens.length, ...(sheet.colWidths ? [sheet.colWidths.length] : [0]));
    const colsXml = Array.from({ length: maxCols }, (_, i) => {
      const explicit = sheet.colWidths?.[i];
      const computed = Math.min(48, Math.max(11, colCharLens[i] ?? 14));
      const width = explicit ?? computed;
      return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
    }).join('');

    let sheetViewsXml = '<sheetViews><sheetView workbookViewId="0"/>';
    if ((sheet.freezeRow && sheet.freezeRow > 0) || (sheet.freezeCol && sheet.freezeCol > 0)) {
      const ySplit = sheet.freezeRow ?? 0;
      const xSplit = sheet.freezeCol ?? 0;
      const topLeft = cellRef(ySplit + 1, xSplit + 1);
      const paneState = ySplit > 0 && xSplit > 0 ? 'bottomRight' : ySplit > 0 ? 'bottomLeft' : 'topRight';
      const xAttr = xSplit > 0 ? ` xSplit="${xSplit}"` : '';
      const yAttr = ySplit > 0 ? ` ySplit="${ySplit}"` : '';
      sheetViewsXml = `<sheetViews><sheetView workbookViewId="0"><pane${xAttr}${yAttr} topLeftCell="${topLeft}" activePane="${paneState}" state="frozen"/></sheetView></sheetViews>`;
    } else {
      sheetViewsXml += '</sheetViews>';
    }

    const autoFilterXml = sheet.autoFilter
      ? `<autoFilter ref="${cellRef(sheet.autoFilter.startRow, sheet.autoFilter.startCol)}:${cellRef(sheet.autoFilter.endRow, sheet.autoFilter.endCol)}"/>`
      : '';

    const mergesXml = sheet.merges && sheet.merges.length > 0
      ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map(m => `<mergeCell ref="${cellRef(m.startRow, m.startCol)}:${cellRef(m.endRow, m.endCol)}"/>`).join('')}</mergeCells>`
      : '';

    const orientation = sheet.landscape === false ? 'portrait' : 'landscape';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
  ${sheetViewsXml}
  <sheetFormatPr defaultRowHeight="19"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowXml}</sheetData>
  ${autoFilterXml}
  ${mergesXml}
  <pageSetup orientation="${orientation}" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
  });

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  ${sheetNames.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <bookViews><workbookView/></bookViews>
  <sheets>
    ${sheetNames.map((name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`;

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetNames.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${sheetNames.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId${sheetNames.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;

  const sstXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">
  ${sharedStrings.map(s => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('')}
</sst>`;

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: buildStylesXml() },
    { name: 'xl/sharedStrings.xml', data: sstXml },
    ...sheetXmlParts.map((xml, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xml })),
  ]);
}
