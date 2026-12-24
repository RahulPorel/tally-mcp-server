// Administrator-controlled per-user / role / group company RBAC & profile policy engine (default deny).

import fs from 'node:fs';
import type { BillNature, CompanyAuthorizer, McpProfile, PartyScopeType, VerifiedPrincipal } from './context.mjs';

export interface PolicyCompanyGrant {
  companies: string[];
  allowedTools?: string[];
  deniedTools?: string[];
  allowedReportTypes?: string[];
  deniedReportTypes?: string[];
  billNatures?: Array<BillNature | '*'>;
  partyTypes?: Array<PartyScopeType | '*'>;
  allowedCollections?: string[];
  deniedCollections?: string[];
  excludedGroups?: string[];
  excludedLedgers?: string[];
}

export type DefaultPolicyGrant = Omit<PolicyCompanyGrant, 'companies'>;

export interface AccessPolicyFile {
  defaultCompanies?: string[];
  defaultGrant?: DefaultPolicyGrant;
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

function readOptionalStringArray(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): string[] | undefined {
  const raw = obj[field];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some(v => typeof v !== 'string')) {
    throw new Error(`Policy "${ctx}.${field}" must be an array of strings.`);
  }
  return raw.map(v => v.trim()).filter(Boolean);
}

function readOptionalEnumArray<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
  allowed: ReadonlySet<string>,
): T[] | undefined {
  const list = readOptionalStringArray(obj, field, ctx);
  if (list === undefined) return undefined;
  const out: T[] = [];
  for (const raw of list) {
    const norm = raw.toLowerCase();
    if (!allowed.has(norm)) {
      throw new Error(`Policy "${ctx}.${field}" contains unsupported value "${raw}".`);
    }
    out.push(norm as T);
  }
  return out;
}

const VALID_BILL_NATURES = new Set(['receivable', 'payable', '*']);
const VALID_PARTY_TYPES = new Set(['debtors', 'creditors', 'all', '*']);

function parsePolicyRules(raw: Record<string, unknown>, ctx: string): DefaultPolicyGrant {
  return {
    ...(readOptionalStringArray(raw, 'allowedTools', ctx) !== undefined
      ? { allowedTools: readOptionalStringArray(raw, 'allowedTools', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'deniedTools', ctx) !== undefined
      ? { deniedTools: readOptionalStringArray(raw, 'deniedTools', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'allowedReportTypes', ctx) !== undefined
      ? { allowedReportTypes: readOptionalStringArray(raw, 'allowedReportTypes', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'deniedReportTypes', ctx) !== undefined
      ? { deniedReportTypes: readOptionalStringArray(raw, 'deniedReportTypes', ctx) }
      : {}),
    ...(readOptionalEnumArray<BillNature | '*'>(raw, 'billNatures', ctx, VALID_BILL_NATURES) !== undefined
      ? { billNatures: readOptionalEnumArray<BillNature | '*'>(raw, 'billNatures', ctx, VALID_BILL_NATURES) }
      : {}),
    ...(readOptionalEnumArray<PartyScopeType | '*'>(raw, 'partyTypes', ctx, VALID_PARTY_TYPES) !== undefined
      ? { partyTypes: readOptionalEnumArray<PartyScopeType | '*'>(raw, 'partyTypes', ctx, VALID_PARTY_TYPES) }
      : {}),
    ...(readOptionalStringArray(raw, 'allowedCollections', ctx) !== undefined
      ? { allowedCollections: readOptionalStringArray(raw, 'allowedCollections', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'deniedCollections', ctx) !== undefined
      ? { deniedCollections: readOptionalStringArray(raw, 'deniedCollections', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'excludedGroups', ctx) !== undefined
      ? { excludedGroups: readOptionalStringArray(raw, 'excludedGroups', ctx) }
      : {}),
    ...(readOptionalStringArray(raw, 'excludedLedgers', ctx) !== undefined
      ? { excludedLedgers: readOptionalStringArray(raw, 'excludedLedgers', ctx) }
      : {}),
  };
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
    const obj = v as Record<string, unknown>;
    const companies = (v as PolicyCompanyGrant).companies
      .map(c => (typeof c === 'string' ? c.trim() : ''))
      .filter(Boolean);
    out[k.trim()] = {
      companies,
      ...parsePolicyRules(obj, `${sectionName}.${k}`),
    };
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

  let defaultGrant: DefaultPolicyGrant | undefined;
  if (obj.defaultGrant !== undefined) {
    if (!obj.defaultGrant || typeof obj.defaultGrant !== 'object' || Array.isArray(obj.defaultGrant)) {
      throw new Error('Policy "defaultGrant" must be an object.');
    }
    defaultGrant = parsePolicyRules(obj.defaultGrant as Record<string, unknown>, 'defaultGrant');
  }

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

  return new AccessPolicy({ defaultCompanies, defaultGrant, users, roles, groups });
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
  private readonly defaultGrant?: PolicyCompanyGrant;
  private readonly users: Map<string, PolicyCompanyGrant>;
  private readonly roles: Map<string, PolicyCompanyGrant>;
  private readonly groups: Map<string, PolicyCompanyGrant>;

  constructor(cfg: {
    defaultCompanies?: string[];
    defaultGrant?: DefaultPolicyGrant;
    users?: Record<string, PolicyCompanyGrant>;
    roles?: Record<string, PolicyCompanyGrant>;
    groups?: Record<string, PolicyCompanyGrant>;
  }) {
    const defCompanies = (cfg.defaultCompanies ?? []).filter(Boolean);
    if (defCompanies.length > 0) {
      this.defaultGrant = {
        companies: defCompanies,
        ...(cfg.defaultGrant ?? {}),
      };
    }
    this.users = new Map(Object.entries(cfg.users ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
    this.roles = new Map(Object.entries(cfg.roles ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
    this.groups = new Map(Object.entries(cfg.groups ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
  }

  private matchedPrincipalGrants(principal: VerifiedPrincipal | undefined): {
    userGrant?: PolicyCompanyGrant;
    nonDefaultGrants: PolicyCompanyGrant[];
    grants: PolicyCompanyGrant[];
  } {
    if (!principal) return { nonDefaultGrants: [], grants: [] };
    const nonDefaultGrants: PolicyCompanyGrant[] = [];
    const userGrant = this.users.get(principal.objectId.trim().toLowerCase());
    if (userGrant) nonDefaultGrants.push(userGrant);
    for (const r of principal.roles) {
      const rg = this.roles.get(r.trim().toLowerCase());
      if (rg) nonDefaultGrants.push(rg);
    }
    for (const g of principal.groups) {
      const gg = this.groups.get(g.trim().toLowerCase());
      if (gg) nonDefaultGrants.push(gg);
    }
    const grants = this.defaultGrant
      ? [this.defaultGrant, ...nonDefaultGrants]
      : [...nonDefaultGrants];
    return { userGrant, nonDefaultGrants, grants };
  }

  private isNameAllowed(
    principal: VerifiedPrincipal | undefined,
    rawName: string,
    getAllow: (g: PolicyCompanyGrant) => string[] | undefined,
    getDeny: (g: PolicyCompanyGrant) => string[] | undefined,
  ): boolean {
    const target = rawName.trim().toLowerCase();
    if (!target) return false;
    const { userGrant, grants } = this.matchedPrincipalGrants(principal);
    if (grants.length === 0) return false;
    if (userGrant) {
      const userDenied = (getDeny(userGrant) ?? []).some(d => d.trim().toLowerCase() === target);
      if (userDenied) return false;
    }
    return grants.some(g => {
      const denied = (getDeny(g) ?? []).some(d => d.trim().toLowerCase() === target);
      if (denied) return false;
      const allow = getAllow(g);
      if (allow === undefined) return true;
      return allow.some(a => {
        const norm = a.trim().toLowerCase();
        return norm === '*' || norm === target;
      });
    });
  }

  private resolveEnumGrants<T extends string>(
    principal: VerifiedPrincipal | undefined,
    getList: (g: PolicyCompanyGrant) => Array<T | '*'> | undefined,
  ): T[] | '*' {
    const { grants } = this.matchedPrincipalGrants(principal);
    if (grants.length === 0) return [];
    const collected = new Set<T>();
    for (const g of grants) {
      const list = getList(g);
      if (list === undefined || list.includes('*')) return '*';
      for (const item of list) {
        if (item !== '*') collected.add(item);
      }
    }
    return [...collected];
  }

  private resolveExclusions(
    principal: VerifiedPrincipal | undefined,
    getExcl: (g: PolicyCompanyGrant) => string[] | undefined,
  ): string[] {
    const { userGrant, nonDefaultGrants, grants } = this.matchedPrincipalGrants(principal);
    if (grants.length === 0) return [];

    // Evaluate exclusions across explicit role/group/user grants when present so a baseline
    // defaultGrant doesn't erase role-level exclusions, while still allowing an unrestricted role
    // (like Tally.Owner) to clear restrictive role exclusions.
    const basis = nonDefaultGrants.length > 0 ? nonDefaultGrants : grants;
    let shared: Map<string, string> | null = null;
    for (const g of basis) {
      const list = (getExcl(g) ?? []).map(s => s.trim()).filter(Boolean);
      const map = new Map<string, string>();
      for (const item of list) map.set(normalizeCompanyName(item), item);
      if (shared === null) {
        shared = map;
      } else {
        for (const key of [...shared.keys()]) {
          if (!map.has(key)) shared.delete(key);
        }
      }
    }

    const combined = new Map<string, string>(shared ?? []);
    if (userGrant) {
      for (const item of (getExcl(userGrant) ?? []).map(s => s.trim()).filter(Boolean)) {
        combined.set(normalizeCompanyName(item), item);
      }
    }
    return [...combined.values()];
  }

  allowedCompanyNames(principal: VerifiedPrincipal | undefined): string[] | '*' {
    const { grants } = this.matchedPrincipalGrants(principal);
    if (grants.length === 0) return [];
    const collected: string[] = [];
    for (const g of grants) {
      collected.push(...g.companies);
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

  isToolAllowed(principal: VerifiedPrincipal | undefined, toolName: string): boolean {
    return this.isNameAllowed(principal, toolName, g => g.allowedTools, g => g.deniedTools);
  }

  isReportTypeAllowed(principal: VerifiedPrincipal | undefined, reportType: string): boolean {
    return this.isNameAllowed(principal, reportType, g => g.allowedReportTypes, g => g.deniedReportTypes);
  }

  isCollectionAllowed(principal: VerifiedPrincipal | undefined, collection: string): boolean {
    return this.isNameAllowed(principal, collection, g => g.allowedCollections, g => g.deniedCollections);
  }

  allowedBillNatures(principal: VerifiedPrincipal | undefined): BillNature[] | '*' {
    return this.resolveEnumGrants<BillNature>(principal, g => g.billNatures);
  }

  allowedPartyTypes(principal: VerifiedPrincipal | undefined): PartyScopeType[] | '*' {
    return this.resolveEnumGrants<PartyScopeType>(principal, g => g.partyTypes);
  }

  excludedLedgerGroups(principal: VerifiedPrincipal | undefined): string[] {
    return this.resolveExclusions(principal, g => g.excludedGroups);
  }

  excludedLedgerNames(principal: VerifiedPrincipal | undefined): string[] {
    return this.resolveExclusions(principal, g => g.excludedLedgers);
  }
}

export function expandExcludedGroupHierarchy(
  excludedGroups: readonly string[],
  coaRows: readonly Record<string, unknown>[],
): Set<string> {
  const expanded = new Set<string>();
  for (const g of excludedGroups) {
    const norm = normalizeCompanyName(g);
    if (norm) expanded.add(norm);
  }
  if (expanded.size === 0 || coaRows.length === 0) return expanded;

  const childrenByParent = new Map<string, string[]>();
  for (const row of coaRows) {
    const child = normalizeCompanyName(String(row.group_name ?? ''));
    const parent = normalizeCompanyName(String(row.group_parent ?? ''));
    if (!child || !parent) continue;
    let children = childrenByParent.get(parent);
    if (!children) {
      children = [];
      childrenByParent.set(parent, children);
    }
    children.push(child);
  }

  const queue = [...expanded];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const children = childrenByParent.get(parent);
    if (!children) continue;
    for (const child of children) {
      if (!expanded.has(child)) {
        expanded.add(child);
        queue.push(child);
      }
    }
  }
  return expanded;
}

export interface RowFilterOptions {
  reportName: string;
  rows: unknown[];
  excludedGroups: ReadonlySet<string>;
  excludedLedgers: ReadonlySet<string>;
  collection?: string;
  allowedPartyTypes?: PartyScopeType[] | '*';
}

export function filterReportRowsByPolicy(opts: RowFilterOptions): { rows: unknown[]; redactedCount: number } {
  const { reportName, rows, excludedGroups, excludedLedgers, collection, allowedPartyTypes } = opts;
  if (!Array.isArray(rows) || rows.length === 0) {
    return { rows: [], redactedCount: 0 };
  }

  const checkPartyType = reportName === 'party-details'
    && allowedPartyTypes !== undefined
    && allowedPartyTypes !== '*';
  const allowDebtors = checkPartyType && (allowedPartyTypes.includes('all') || allowedPartyTypes.includes('debtors'));
  const allowCreditors = checkPartyType && (allowedPartyTypes.includes('all') || allowedPartyTypes.includes('creditors'));

  if (!checkPartyType && excludedGroups.size === 0 && excludedLedgers.size === 0) {
    return { rows, redactedCount: 0 };
  }

  const kept: unknown[] = [];
  let redactedCount = 0;

  for (const item of rows) {
    const row = (item && typeof item === 'object') ? (item as Record<string, unknown>) : null;
    if (!row) {
      kept.push(item);
      continue;
    }

    let hidden = false;

    if (excludedGroups.size > 0) {
      const groupCandidates = [row.group_name, row.group_parent, row.parent_group];
      if (reportName === 'list-master' && collection === 'group') {
        groupCandidates.push(row.name);
      }
      if (groupCandidates.some(v => v != null && excludedGroups.has(normalizeCompanyName(String(v))))) {
        hidden = true;
      }
    }

    if (!hidden && excludedLedgers.size > 0) {
      const ledgerCandidates = [row.ledger_name, row.party_name, row.party_ledger];
      if (reportName === 'list-master' && (!collection || collection === 'ledger')) {
        ledgerCandidates.push(row.name);
      }
      if (ledgerCandidates.some(v => v != null && excludedLedgers.has(normalizeCompanyName(String(v))))) {
        hidden = true;
      }
    }

    if (!hidden && checkPartyType) {
      const pType = normalizeCompanyName(String(row.party_type ?? ''));
      if (pType.includes('debtor') && !allowDebtors) hidden = true;
      if (pType.includes('creditor') && !allowCreditors) hidden = true;
    }

    if (hidden) {
      redactedCount++;
    } else {
      kept.push(item);
    }
  }

  return { rows: kept, redactedCount };
}

export async function resolvePrincipalPolicyFilters(
  pullFn: (reportName: string, params: Map<string, any>) => Promise<{ data?: any; error?: string }>,
  policy: CompanyAuthorizer | undefined,
  principal: VerifiedPrincipal | undefined,
  targetCompany?: string,
  preloadedCoaRows?: unknown[],
): Promise<{
  excludedGroups: Set<string>;
  excludedLedgers: Set<string>;
  allowedPartyTypes: PartyScopeType[] | '*';
}> {
  if (!policy) {
    return { excludedGroups: new Set(), excludedLedgers: new Set(), allowedPartyTypes: '*' };
  }
  const rawGroups = policy.excludedLedgerGroups?.(principal) ?? [];
  const rawLedgers = policy.excludedLedgerNames?.(principal) ?? [];
  const allowedPartyTypes = policy.allowedPartyTypes?.(principal) ?? '*';

  const excludedLedgers = new Set(rawLedgers.map(normalizeCompanyName).filter(Boolean));
  let coaRows: readonly Record<string, unknown>[] = Array.isArray(preloadedCoaRows)
    ? (preloadedCoaRows as Record<string, unknown>[])
    : [];

  if (rawGroups.length > 0 && coaRows.length === 0) {
    try {
      const coaParams = new Map<string, any>();
      if (targetCompany) coaParams.set('targetCompany', targetCompany);
      const coaResp = await pullFn('chart-of-accounts', coaParams);
      if (Array.isArray(coaResp.data)) {
        coaRows = coaResp.data as Record<string, unknown>[];
      }
    } catch {
      // Fall back to direct group names when hierarchy lookup is unavailable.
    }
  }

  return {
    excludedGroups: expandExcludedGroupHierarchy(rawGroups, coaRows),
    excludedLedgers,
    allowedPartyTypes,
  };
}
