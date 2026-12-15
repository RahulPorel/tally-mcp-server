// Administrator-controlled per-user / role / group company RBAC & profile policy engine (default deny).

import fs from 'node:fs';
import type { CompanyAuthorizer, McpProfile, VerifiedPrincipal } from './context.mjs';

export interface PolicyCompanyGrant {
  companies: string[];
}

export interface AccessPolicyFile {
  defaultCompanies?: string[];
  users?: Record<string, PolicyCompanyGrant>;
  roles?: Record<string, PolicyCompanyGrant>;
  groups?: Record<string, PolicyCompanyGrant>;
}

/** Strict allowlist of read-only MCP tools permitted in the production review-readonly profile. */
export const REVIEW_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'status',
  'get-period',
  'list-loaded-companies',
  'list-master',
  'search-master',
  'chart-of-accounts',
  'trial-balance',
  'profit-loss',
  'balance-sheet',
  'stock-summary',
  'ledger-balance',
  'stock-item-balance',
  'bills-outstanding',
  'party-details',
  'locate-voucher',
  'find-voucher-by-reference',
  'ledger-account',
  'stock-item-account',
  'gst-voucher-details',
  'stock-item-gst',
  'gst-hsn-summary',
  'gstr1-summary',
  'gstr2-summary',
  'list-excel-report-templates',
  'generate-excel-report',
  'export-table-to-excel',
]);

export function isToolAllowedInProfile(toolName: string, profile: McpProfile): boolean {
  if (profile === 'full') return true;
  return REVIEW_READONLY_TOOLS.has(toolName);
}

export function normalizeCompanyName(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function validateGrantSection(raw: unknown, sectionName: string): Record<string, PolicyCompanyGrant> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Policy section "${sectionName}" must be an object.`);
  }
  const out: Record<string, PolicyCompanyGrant> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray((v as PolicyCompanyGrant).companies)) {
      throw new Error(`Policy entry "${sectionName}.${k}" must specify a "companies" string array.`);
    }
    const companies = (v as PolicyCompanyGrant).companies
      .map(c => (typeof c === 'string' ? c.trim() : ''))
      .filter(Boolean);
    out[k.trim()] = { companies };
  }
  return out;
}

export function parseAccessPolicy(raw: unknown): AccessPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Access policy JSON must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  const defaultCompanies = obj.defaultCompanies === undefined
    ? []
    : (Array.isArray(obj.defaultCompanies)
      ? obj.defaultCompanies.map(c => (typeof c === 'string' ? c.trim() : '')).filter(Boolean)
      : (() => { throw new Error('Policy "defaultCompanies" must be an array of strings.'); })());

  const users = validateGrantSection(obj.users, 'users');
  const roles = validateGrantSection(obj.roles, 'roles');
  const groups = validateGrantSection(obj.groups, 'groups');

  if (
    defaultCompanies.length === 0 &&
    Object.keys(users).length === 0 &&
    Object.keys(roles).length === 0 &&
    Object.keys(groups).length === 0
  ) {
    throw new Error('Access policy defines zero company grants (empty policy).');
  }

  return new AccessPolicy({ defaultCompanies, users, roles, groups });
}

export function loadAccessPolicyFile(filePath: string): AccessPolicy {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error('AUTH_POLICY_PATH is required in entra-jwt mode.');
  }
  const text = fs.readFileSync(trimmed, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse AUTH_POLICY_PATH JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseAccessPolicy(parsed);
}

export class AccessPolicy implements CompanyAuthorizer {
  private readonly defaultCompanies: string[];
  private readonly users: Map<string, string[]>;
  private readonly roles: Map<string, string[]>;
  private readonly groups: Map<string, string[]>;

  constructor(cfg: {
    defaultCompanies?: string[];
    users?: Record<string, PolicyCompanyGrant>;
    roles?: Record<string, PolicyCompanyGrant>;
    groups?: Record<string, PolicyCompanyGrant>;
  }) {
    this.defaultCompanies = (cfg.defaultCompanies ?? []).filter(Boolean);
    this.users = new Map(Object.entries(cfg.users ?? {}).map(([k, v]) => [k.toLowerCase(), v.companies]));
    this.roles = new Map(Object.entries(cfg.roles ?? {}).map(([k, v]) => [k, v.companies]));
    this.groups = new Map(Object.entries(cfg.groups ?? {}).map(([k, v]) => [k.toLowerCase(), v.companies]));
  }

  allowedCompanyNames(principal: VerifiedPrincipal | undefined): string[] | '*' {
    if (!principal) return [];
    const collected: string[] = [...this.defaultCompanies];
    const oidGrants = this.users.get(principal.objectId.toLowerCase());
    if (oidGrants) collected.push(...oidGrants);
    for (const r of principal.roles) {
      const rg = this.roles.get(r);
      if (rg) collected.push(...rg);
    }
    for (const g of principal.groups) {
      const gg = this.groups.get(g.toLowerCase());
      if (gg) collected.push(...gg);
    }
    if (collected.includes('*')) return '*';
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const c of collected) {
      const norm = normalizeCompanyName(c);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      unique.push(c);
    }
    return unique;
  }

  isCompanyAllowed(principal: VerifiedPrincipal | undefined, companyName: string): boolean {
    const requested = normalizeCompanyName(companyName);
    if (!requested) return false;
    const allowed = this.allowedCompanyNames(principal);
    if (allowed === '*') return true;
    return allowed.some(c => normalizeCompanyName(c) === requested);
  }

  filterAllowedCompanies(principal: VerifiedPrincipal | undefined, companyNames: string[]): string[] {
    const allowed = this.allowedCompanyNames(principal);
    if (allowed === '*') return [...companyNames];
    const allowedNorms = new Set(allowed.map(normalizeCompanyName));
    return companyNames.filter(name => allowedNorms.has(normalizeCompanyName(name)));
  }
}
