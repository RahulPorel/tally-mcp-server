// Bounded, expiring in-memory store for generated Excel workbooks + signed token/cookie helpers.

import crypto from 'node:crypto';
import { buildWorkbookPdf } from '../pdf-writer.mjs';
import type { SheetSpec } from '../xlsx-writer.mjs';
import type { ReportType } from './types.mjs';

export interface StoredReport {
  id: string;
  fileName: string;
  reportType: ReportType | 'table_export';
  title: string;
  company: string;
  ownerOid?: string;
  tenantId?: string;
  buffer: Buffer;
  sizeBytes: number;
  sheetSpecs?: SheetSpec[];
  pdfBuffer?: Buffer;
  pdfSizeBytes?: number;
  createdAt: number;
  expiresAt: number;
}

export interface ReportStoreOptions {
  ttlMs?: number;
  maxReports?: number;
  maxTotalBytes?: number;
  signingSecret?: string;
  now?: () => number;
}

export type ReportDownloadAuthMode = 'session-or-password' | 'signed-token' | 'entra-bearer';

export function parseReportDownloadAuthMode(raw: string | undefined): ReportDownloadAuthMode {
  const norm = (raw ?? '').trim().toLowerCase();
  if (norm === 'signed-token') return 'signed-token';
  if (norm === 'entra-bearer') return 'entra-bearer';
  return 'session-or-password';
}

export function sanitizeDownloadFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/\.\.+/g, '_')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!clean) return 'Tally_Report.xlsx';
  return clean.toLowerCase().endsWith('.xlsx') ? clean : `${clean}.xlsx`;
}

export class ReportStore {
  private readonly items = new Map<string, StoredReport>();
  private totalBytes = 0;
  private readonly ttlMs: number;
  private readonly maxReports: number;
  private readonly maxTotalBytes: number;
  private readonly signingSecret: Buffer;
  private readonly now: () => number;

  constructor(options: ReportStoreOptions = {}) {
    this.ttlMs = Math.max(1000, options.ttlMs ?? 15 * 60 * 1000);
    this.maxReports = Math.max(1, options.maxReports ?? 50);
    this.maxTotalBytes = Math.max(64 * 1024, options.maxTotalBytes ?? 50 * 1024 * 1024);
    this.signingSecret = options.signingSecret
      ? crypto.createHash('sha256').update(options.signingSecret).digest()
      : crypto.randomBytes(32);
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.pruneExpired();
    return this.items.size;
  }

  get bytes(): number {
    this.pruneExpired();
    return this.totalBytes;
  }

  pruneExpired(): number {
    const t = this.now();
    let removed = 0;
    for (const [id, entry] of this.items) {
      if (entry.expiresAt <= t) {
        this.items.delete(id);
        this.totalBytes -= entry.sizeBytes + (entry.pdfSizeBytes ?? 0);
        removed++;
      }
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
    return removed;
  }

  put(input: {
    fileName: string;
    reportType: ReportType | 'table_export';
    title: string;
    company: string;
    ownerOid?: string;
    tenantId?: string;
    buffer: Buffer;
    sheetSpecs?: SheetSpec[];
  }): StoredReport {
    this.pruneExpired();
    const sizeBytes = input.buffer.length;
    if (sizeBytes > this.maxTotalBytes) {
      throw new Error(`Generated workbook (${sizeBytes} bytes) exceeds store limit (${this.maxTotalBytes} bytes).`);
    }

    while (this.items.size >= this.maxReports || this.totalBytes + sizeBytes > this.maxTotalBytes) {
      const oldestKey = this.items.keys().next().value;
      if (!oldestKey) break;
      const victim = this.items.get(oldestKey)!;
      this.items.delete(oldestKey);
      this.totalBytes -= victim.sizeBytes + (victim.pdfSizeBytes ?? 0);
    }

    const now = this.now();
    const id = crypto.randomBytes(18).toString('base64url');
    const record: StoredReport = {
      id,
      fileName: sanitizeDownloadFileName(input.fileName),
      reportType: input.reportType,
      title: input.title,
      company: input.company,
      ...(input.ownerOid ? { ownerOid: input.ownerOid } : {}),
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
      buffer: input.buffer,
      sizeBytes,
      ...(input.sheetSpecs ? { sheetSpecs: input.sheetSpecs } : {}),
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.items.set(id, record);
    this.totalBytes += sizeBytes;
    return record;
  }

  getPdf(id: string): Buffer | undefined {
    const entry = this.get(id);
    if (!entry) return undefined;
    if (entry.pdfBuffer) return entry.pdfBuffer;

    const specs: SheetSpec[] = entry.sheetSpecs && entry.sheetSpecs.length > 0
      ? entry.sheetSpecs
      : [{
          name: entry.title || 'Report',
          rows: [
            [{ type: 'string', value: entry.title || 'Tally Report', style: 'title' }],
            [{ type: 'string', value: `Company: ${entry.company}`, style: 'subtitle' }],
          ],
        }];

    const pdfBuffer = buildWorkbookPdf(specs, {
      title: entry.title,
      company: entry.company,
    });

    // Respect maxTotalBytes cap while never evicting the active report itself.
    if (pdfBuffer.length + entry.sizeBytes <= this.maxTotalBytes) {
      for (const [otherId, victim] of this.items) {
        if (this.totalBytes + pdfBuffer.length <= this.maxTotalBytes) break;
        if (otherId === id) continue;
        this.items.delete(otherId);
        this.totalBytes -= victim.sizeBytes + (victim.pdfSizeBytes ?? 0);
      }
      if (this.totalBytes + pdfBuffer.length <= this.maxTotalBytes) {
        entry.pdfBuffer = pdfBuffer;
        entry.pdfSizeBytes = pdfBuffer.length;
        this.totalBytes += pdfBuffer.length;
      }
    }

    return pdfBuffer;
  }

  get(id: string): StoredReport | undefined {
    if (!id || typeof id !== 'string') return undefined;
    const entry = this.items.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.items.delete(id);
      this.totalBytes -= entry.sizeBytes + (entry.pdfSizeBytes ?? 0);
      return undefined;
    }
    // Refresh insertion order for LRU.
    this.items.delete(id);
    this.items.set(id, entry);
    return entry;
  }

  createSignedToken(reportId: string, expiresAt: number): string {
    const payload = `${reportId}.${expiresAt}`;
    const mac = crypto.createHmac('sha256', this.signingSecret).update(payload).digest('base64url');
    return `${expiresAt}.${mac}`;
  }

  verifySignedToken(reportId: string, token: unknown): boolean {
    if (typeof token !== 'string' || !token) return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const expStr = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= this.now() || !sig) return false;
    const expected = crypto
      .createHmac('sha256', this.signingSecret)
      .update(`${reportId}.${expStr}`)
      .digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  createSessionCookieValue(ttlMs: number = 60 * 60 * 1000): string {
    const exp = this.now() + Math.max(1000, ttlMs);
    const nonce = crypto.randomBytes(12).toString('base64url');
    const payload = `${exp}.${nonce}`;
    const mac = crypto.createHmac('sha256', this.signingSecret).update(`cookie:${payload}`).digest('base64url');
    return `${payload}.${mac}`;
  }

  verifySessionCookieValue(raw: unknown): boolean {
    if (typeof raw !== 'string' || !raw) return false;
    const parts = raw.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= this.now() || !nonce || !sig) return false;
    const expected = crypto
      .createHmac('sha256', this.signingSecret)
      .update(`cookie:${expStr}.${nonce}`)
      .digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}

export function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}
