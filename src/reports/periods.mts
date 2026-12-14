// Date, Financial Year, and Quarter bucketing helpers for Tally Excel reports.

export interface QuarterWindow {
  key: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  label: string;
  fromDate: string;
  toDate: string;
}

export interface ResolvedPeriod {
  fromDate: string;
  toDate: string;
  label: string;
  fyStartMonth: number;
  quarters: QuarterWindow[];
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isValidIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const d = Number(m[3]);
  if (mon < 1 || mon > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mon - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mon - 1 && dt.getUTCDate() === d;
}

export function parseIsoUtc(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`Invalid ISO date "${s}". Expected YYYY-MM-DD.`);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(dt.getTime()) || formatUtcIso(dt) !== s.trim()) {
    throw new Error(`Invalid calendar date "${s}". Expected YYYY-MM-DD.`);
  }
  return dt;
}

export function formatUtcIso(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function dayBeforeIso(isoDate: string): string {
  const dt = parseIsoUtc(isoDate);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return formatUtcIso(dt);
}

export function lastDayOfMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function toIsoDateFromUnknown(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    // utility.Date.parse constructs local midnight Date objects.
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  if (isValidIsoDate(s)) return s;
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})T/.exec(s);
  if (isoPrefix && isValidIsoDate(isoPrefix[1]!)) return isoPrefix[1]!;
  return null;
}

/** Parses financialYear strings such as "2025-26", "FY2025-26", "FY 2025-2026", or "2025". */
export function parseFinancialYearBounds(
  financialYear: string,
  fyStartMonth: number = 4
): { fromDate: string; toDate: string; label: string } {
  const clean = financialYear.trim().toUpperCase().replace(/^FY\s*/, '');
  const span = /^(\d{4})\s*[-/]\s*(\d{2}|\d{4})$/.exec(clean);
  let startYear: number;
  if (span) {
    startYear = Number(span[1]);
    const rawEnd = span[2]!;
    const expectedEnd = fyStartMonth === 1 ? startYear : startYear + 1;
    const endYear = rawEnd.length === 2 ? Number(`${String(expectedEnd).slice(0, 2)}${rawEnd}`) : Number(rawEnd);
    if (fyStartMonth > 1 && endYear !== startYear + 1) {
      throw new Error(`Invalid financialYear "${financialYear}". Expected consecutive years like "2025-26".`);
    }
  } else if (/^\d{4}$/.test(clean)) {
    startYear = Number(clean);
  } else {
    throw new Error(`Invalid financialYear "${financialYear}". Use "2025-26" or explicit fromDate/toDate (YYYY-MM-DD).`);
  }

  const startMonth = Math.min(12, Math.max(1, Math.trunc(fyStartMonth)));
  const fromDate = `${startYear}-${String(startMonth).padStart(2, '0')}-01`;
  const endMonth = startMonth === 1 ? 12 : startMonth - 1;
  const endYear = startMonth === 1 ? startYear : startYear + 1;
  const endDay = lastDayOfMonth(endYear, endMonth);
  const toDate = `${endYear}-${String(endMonth).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
  const label = startMonth === 1
    ? `CY ${startYear}`
    : `FY ${startYear}-${String(endYear).slice(-2)}`;
  return { fromDate, toDate, label };
}

/** Returns the current Indian FY (or configured FY start month) bounds for a reference date. */
export function defaultFinancialYearBounds(refDate: Date = new Date(), fyStartMonth: number = 4): { fromDate: string; toDate: string; label: string } {
  const m = refDate.getMonth() + 1;
  const y = refDate.getFullYear();
  const startYear = m >= fyStartMonth ? y : y - 1;
  return parseFinancialYearBounds(`${startYear}-${String(startYear + 1).slice(-2)}`, fyStartMonth);
}

/** Splits an arbitrary date range into FY quarters (Q1..Q4) clamped to [fromDate, toDate]. */
export function splitIntoQuarters(fromDate: string, toDate: string, fyStartMonth: number = 4): QuarterWindow[] {
  const start = parseIsoUtc(fromDate);
  const end = parseIsoUtc(toDate);
  if (start.getTime() > end.getTime()) {
    throw new Error(`fromDate (${fromDate}) cannot be after toDate (${toDate}).`);
  }

  const baseMonth = Math.min(12, Math.max(1, Math.trunc(fyStartMonth)));
  const startYear = start.getUTCFullYear();
  const startMonth = start.getUTCMonth() + 1;
  const firstFyYear = startMonth >= baseMonth ? startYear : startYear - 1;

  const endYear = end.getUTCFullYear();
  const endMonth = end.getUTCMonth() + 1;
  const lastFyYear = endMonth >= baseMonth ? endYear : endYear - 1;

  const windows: QuarterWindow[] = [];
  const multiYear = lastFyYear > firstFyYear;

  for (let fyYear = firstFyYear; fyYear <= lastFyYear; fyYear++) {
    for (let qIdx = 0; qIdx < 4; qIdx++) {
      const qNum = (qIdx + 1) as 1 | 2 | 3 | 4;
      const offsetStart = qIdx * 3;
      const qStartMonth0 = (baseMonth - 1 + offsetStart) % 12;
      const qStartYear = fyYear + Math.floor((baseMonth - 1 + offsetStart) / 12);
      const offsetEnd = qIdx * 3 + 2;
      const qEndMonth0 = (baseMonth - 1 + offsetEnd) % 12;
      const qEndYear = fyYear + Math.floor((baseMonth - 1 + offsetEnd) / 12);

      const qFrom = `${qStartYear}-${String(qStartMonth0 + 1).padStart(2, '0')}-01`;
      const qTo = `${qEndYear}-${String(qEndMonth0 + 1).padStart(2, '0')}-${String(lastDayOfMonth(qEndYear, qEndMonth0 + 1)).padStart(2, '0')}`;

      const clampedFrom = qFrom < fromDate ? fromDate : qFrom;
      const clampedTo = qTo > toDate ? toDate : qTo;
      if (clampedFrom <= clampedTo) {
        const key = `Q${qNum}` as 'Q1' | 'Q2' | 'Q3' | 'Q4';
        const span = `${MONTH_NAMES[qStartMonth0]}-${MONTH_NAMES[qEndMonth0]} ${qEndYear}`;
        const fyTag = multiYear ? ` FY${fyYear}-${String(fyYear + 1).slice(-2)}` : '';
        windows.push({
          key,
          label: `${key}${fyTag} (${span})`,
          fromDate: clampedFrom,
          toDate: clampedTo,
        });
      }
    }
  }
  return windows;
}

export function resolveReportPeriod(opts: {
  fromDate?: string;
  toDate?: string;
  financialYear?: string;
  fyStartMonth?: number;
  fallbackFromDate?: string | null;
  fallbackToDate?: string | null;
}): ResolvedPeriod {
  const fyStartMonth = opts.fyStartMonth ?? 4;
  let fromDate: string;
  let toDate: string;
  let label: string;

  if (opts.fromDate && opts.toDate) {
    if (!isValidIsoDate(opts.fromDate) || !isValidIsoDate(opts.toDate)) {
      throw new Error(`fromDate and toDate must be valid YYYY-MM-DD dates (got ${opts.fromDate}, ${opts.toDate}).`);
    }
    fromDate = opts.fromDate.trim();
    toDate = opts.toDate.trim();
    label = `${fromDate} to ${toDate}`;
  } else if (opts.fromDate || opts.toDate) {
    throw new Error('Provide both fromDate and toDate, or provide financialYear.');
  } else if (opts.financialYear) {
    const parsed = parseFinancialYearBounds(opts.financialYear, fyStartMonth);
    fromDate = parsed.fromDate;
    toDate = parsed.toDate;
    label = parsed.label;
  } else if (opts.fallbackFromDate && opts.fallbackToDate && isValidIsoDate(opts.fallbackFromDate) && isValidIsoDate(opts.fallbackToDate)) {
    fromDate = opts.fallbackFromDate;
    toDate = opts.fallbackToDate;
    label = `${fromDate} to ${toDate}`;
  } else {
    const def = defaultFinancialYearBounds(new Date(), fyStartMonth);
    fromDate = def.fromDate;
    toDate = def.toDate;
    label = def.label;
  }

  const quarters = splitIntoQuarters(fromDate, toDate, fyStartMonth);
  return { fromDate, toDate, label, fyStartMonth, quarters };
}

export function quarterKeyForIso(isoDate: string, fyStartMonth: number = 4): 'Q1' | 'Q2' | 'Q3' | 'Q4' {
  const dt = parseIsoUtc(isoDate);
  const month = dt.getUTCMonth() + 1;
  const rel = (month - fyStartMonth + 12) % 12;
  const q = Math.floor(rel / 3) + 1;
  return `Q${q}` as 'Q1' | 'Q2' | 'Q3' | 'Q4';
}

export function monthKeyForIso(isoDate: string): string {
  return isoDate.slice(0, 7);
}
