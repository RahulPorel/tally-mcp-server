// Configurable report group & business-line segment mappings plus Tally COA hierarchy traversal.

import fs from 'node:fs';
import { z } from 'zod';

export const SegmentRuleSchema = z.object({
  title: z.string().min(1),
  costCentres: z.array(z.string()).default([]),
  revenueGroups: z.array(z.string()).default([]),
  revenueLedgers: z.array(z.string()).default([]),
  revenueKeywords: z.array(z.string()).default([]),
  directCostGroups: z.array(z.string()).default([]),
  directCostLedgers: z.array(z.string()).default([]),
  directCostKeywords: z.array(z.string()).default([]),
  opexGroups: z.array(z.string()).default([]),
  opexLedgers: z.array(z.string()).default([]),
  opexKeywords: z.array(z.string()).default([]),
  sharedOpexAllocationPct: z.number().min(0).max(100).default(0),
});

export type SegmentRule = z.infer<typeof SegmentRuleSchema>;

export const ReportMappingsSchema = z.object({
  fyStartMonth: z.number().int().min(1).max(12).default(4),
  cashAndBankGroups: z.array(z.string()).default([
    'Cash-in-Hand',
    'Bank Accounts',
    'Bank OD A/c',
    'Bank OCC A/c',
  ]),
  investingGroups: z.array(z.string()).default([
    'Investments',
    'Fixed Assets',
    'Capital Work-in-Progress',
  ]),
  investingKeywords: z.array(z.string()).default([
    'investment',
    'mutual fund',
    'fixed deposit',
    'fd ',
    'shares',
    'equity',
    'capex',
    'capital expenditure',
    'equipment',
    'laptop',
    'furniture',
    'machinery',
  ]),
  financingGroups: z.array(z.string()).default([
    'Capital Account',
    'Loans (Liability)',
    'Secured Loans',
    'Unsecured Loans',
    'Reserves & Surplus',
  ]),
  financingKeywords: z.array(z.string()).default([
    'loan',
    'term loan',
    'emi',
    'capital',
    'drawings',
    'dividend',
    'share capital',
    'repayment',
    'borrowing',
  ]),
  investmentGroups: z.array(z.string()).default([
    'Investments',
    'Deposits (Asset)',
  ]),
  investmentKeywords: z.array(z.string()).default([
    'investment',
    'mutual fund',
    'fixed deposit',
    'fd ',
    'shares',
    'equity',
    'bond',
    'debenture',
    'sip',
    'demat',
    'ppf',
    'nps',
    'term deposit',
  ]),
  investmentIncomeKeywords: z.array(z.string()).default([
    'dividend',
    'interest on fd',
    'interest on fixed deposit',
    'interest on investment',
    'capital gain',
    'mutual fund',
  ]),
  expenseGroups: z.array(z.string()).default([
    'Direct Expenses',
    'Indirect Expenses',
  ]),
  includePurchaseInExpenseSheet: z.boolean().default(false),
  segments: z.object({
    m365: SegmentRuleSchema,
    it_security: SegmentRuleSchema,
    si_fms: SegmentRuleSchema,
  }),
});

export type ReportMappings = z.infer<typeof ReportMappingsSchema>;

export const DEFAULT_REPORT_MAPPINGS: ReportMappings = ReportMappingsSchema.parse({
  fyStartMonth: 4,
  segments: {
    m365: {
      title: 'M365 Profitability (Quarterly)',
      costCentres: ['m365', 'microsoft 365', 'office 365', 'o365'],
      revenueKeywords: ['m365', 'microsoft 365', 'office 365', 'o365', 'microsoft csp', 'copilot', 'exchange online', 'teams'],
      directCostKeywords: ['m365', 'microsoft 365', 'office 365', 'o365', 'microsoft csp', 'microsoft license'],
      opexKeywords: ['m365', 'microsoft 365', 'o365'],
      sharedOpexAllocationPct: 0,
    },
    it_security: {
      title: 'IT Security Profitability (Quarterly)',
      costCentres: ['it security', 'cyber security', 'cybersecurity', 'security', 'soc'],
      revenueKeywords: ['it security', 'cyber security', 'cybersecurity', 'security', 'firewall', 'endpoint', 'edr', 'siem', 'soc', 'vapt', 'sophos', 'fortinet', 'crowdstrike', 'palo alto', 'sentinelone', 'antivirus'],
      directCostKeywords: ['it security', 'cyber security', 'cybersecurity', 'security', 'firewall', 'endpoint', 'edr', 'siem', 'soc', 'sophos', 'fortinet', 'crowdstrike', 'palo alto', 'sentinelone', 'antivirus'],
      opexKeywords: ['it security', 'security', 'soc'],
      sharedOpexAllocationPct: 0,
    },
    si_fms: {
      title: 'SI & FMS Profitability (Quarterly)',
      costCentres: ['si & fms', 'si and fms', 'si/fms', 'si', 'fms', 'system integration', 'facility management', 'managed services'],
      revenueKeywords: ['si & fms', 'si and fms', 'si/fms', 'system integration', 'facility management', 'fms', 'amc', 'manpower', 'onsite', 'managed service', 'implementation', 'deployment', 'cabling', 'networking', 'si billing', 'si service'],
      directCostKeywords: ['si & fms', 'si and fms', 'system integration', 'facility management', 'fms', 'subcontract', 'manpower', 'onsite', 'amc', 'cabling', 'hardware', 'networking'],
      opexKeywords: ['si & fms', 'fms', 'system integration'],
      sharedOpexAllocationPct: 0,
    },
  },
});

export function loadReportMappings(customPath?: string): { mappings: ReportMappings; source: string; warning?: string } {
  const filePath = customPath ?? process.env.TALLY_REPORT_MAPPINGS_PATH;
  if (!filePath || !fs.existsSync(filePath)) {
    return { mappings: DEFAULT_REPORT_MAPPINGS, source: 'built-in defaults' };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const parsed = ReportMappingsSchema.parse({
      ...DEFAULT_REPORT_MAPPINGS,
      ...raw,
      segments: {
        m365: { ...DEFAULT_REPORT_MAPPINGS.segments.m365, ...(raw?.segments?.m365 ?? {}) },
        it_security: { ...DEFAULT_REPORT_MAPPINGS.segments.it_security, ...(raw?.segments?.it_security ?? {}) },
        si_fms: { ...DEFAULT_REPORT_MAPPINGS.segments.si_fms, ...(raw?.segments?.si_fms ?? {}) },
      },
    });
    return { mappings: parsed, source: filePath };
  } catch (err) {
    return {
      mappings: DEFAULT_REPORT_MAPPINGS,
      source: 'built-in defaults (fallback)',
      warning: `Could not load report mappings from ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface CoaGroupRow {
  group_name: string;
  group_parent?: string;
  bs_pl?: string;
  dr_cr?: string;
  affects_gross_profit?: string;
}

export interface GroupInfo {
  name: string;
  parent: string;
  primaryGroup: string;
  ancestors: string[]; // lower-cased group + ancestors including primaryGroup
  bsPl: 'BS' | 'PL' | '';
  drCr: 'D' | 'C' | '';
  affectsGrossProfit: boolean;
}

export function buildCoaTree(rows: CoaGroupRow[]): Map<string, GroupInfo> {
  const byLower = new Map<string, CoaGroupRow>();
  for (const r of rows) {
    if (r.group_name) byLower.set(r.group_name.trim().toLowerCase(), r);
  }
  const tree = new Map<string, GroupInfo>();
  for (const r of rows) {
    const name = (r.group_name ?? '').trim();
    if (!name) continue;
    const ancestors: string[] = [];
    const seen = new Set<string>();
    let cur: CoaGroupRow | undefined = r;
    let primary = name;
    while (cur) {
      const curName = (cur.group_name ?? '').trim();
      const key = curName.toLowerCase();
      if (!curName || seen.has(key)) break;
      seen.add(key);
      ancestors.push(key);
      primary = curName;
      const parent = (cur.group_parent ?? '').trim();
      if (!parent) break;
      const next = byLower.get(parent.toLowerCase());
      if (!next) {
        ancestors.push(parent.toLowerCase());
        primary = parent;
        break;
      }
      cur = next;
    }
    tree.set(name.toLowerCase(), {
      name,
      parent: (r.group_parent ?? '').trim(),
      primaryGroup: primary,
      ancestors,
      bsPl: r.bs_pl === 'BS' ? 'BS' : r.bs_pl === 'PL' ? 'PL' : '',
      drCr: r.dr_cr === 'D' ? 'D' : r.dr_cr === 'C' ? 'C' : '',
      affectsGrossProfit: r.affects_gross_profit === 'Y',
    });
  }
  return tree;
}

export function groupMatchesAny(groupName: string | undefined, targets: string[], tree: Map<string, GroupInfo>): boolean {
  const g = (groupName ?? '').trim().toLowerCase();
  if (!g) return false;
  const targetSet = new Set(targets.map(t => t.trim().toLowerCase()).filter(Boolean));
  if (targetSet.has(g)) return true;
  const info = tree.get(g);
  if (!info) return false;
  return info.ancestors.some(a => targetSet.has(a));
}

export function primaryGroupOf(groupName: string | undefined, tree: Map<string, GroupInfo>): string {
  const g = (groupName ?? '').trim();
  if (!g) return 'Unclassified';
  return tree.get(g.toLowerCase())?.primaryGroup ?? g;
}

export function textMatchesKeyword(text: string, keywords: string[]): string | null {
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    const clean = kw.trim().toLowerCase();
    if (!clean) continue;
    // Short tokens (<= 3 chars like "si", "fd") match on word boundaries to avoid matching "basic", "commission", etc.
    if (clean.length <= 3) {
      const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(lower)) return kw;
    } else if (lower.includes(clean)) {
      return kw;
    }
  }
  return null;
}
