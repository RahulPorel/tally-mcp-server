// Verified principal & request-scoped authorization context for MCP sessions and tool execution.

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export type AuthMode = 'local-oauth-password' | 'entra-jwt';
export type McpProfile = 'full' | 'review-readonly';

export interface VerifiedPrincipal {
  authType: 'entra-jwt' | 'local-oauth';
  tenantId: string;
  objectId: string;
  clientId?: string;
  scopes: string[];
  roles: string[];
  groups: string[];
}

export type BillNature = 'receivable' | 'payable';
export type PartyScopeType = 'debtors' | 'creditors' | 'all';

export interface CompanyAuthorizer {
  isCompanyAllowed(principal: VerifiedPrincipal | undefined, companyName: string): boolean;
  filterAllowedCompanies(principal: VerifiedPrincipal | undefined, companyNames: string[]): string[];
  allowedCompanyNames(principal: VerifiedPrincipal | undefined): string[] | '*';
  isToolAllowed?(principal: VerifiedPrincipal | undefined, toolName: string): boolean;
  isReportTypeAllowed?(principal: VerifiedPrincipal | undefined, reportType: string): boolean;
  isCollectionAllowed?(principal: VerifiedPrincipal | undefined, collection: string): boolean;
  allowedBillNatures?(principal: VerifiedPrincipal | undefined): BillNature[] | '*';
  allowedPartyTypes?(principal: VerifiedPrincipal | undefined): PartyScopeType[] | '*';
  excludedLedgerGroups?(principal: VerifiedPrincipal | undefined): string[];
  excludedLedgerNames?(principal: VerifiedPrincipal | undefined): string[];
}

export interface McpRequestContext {
  profile: McpProfile;
  principal?: VerifiedPrincipal;
  policy?: CompanyAuthorizer;
  correlationId: string;
  redactAudit: boolean;
  targetCompany?: string;
}

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function parseAuthMode(raw: string | undefined): AuthMode {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'local-oauth-password') return 'local-oauth-password';
  if (normalized === 'entra-jwt') return 'entra-jwt';
  throw new Error(`Invalid AUTH_MODE "${raw}". Expected "local-oauth-password" or "entra-jwt".`);
}

export function parseMcpProfile(raw: string | undefined): McpProfile {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'full') return 'full';
  if (normalized === 'review-readonly') return 'review-readonly';
  throw new Error(`Invalid MCP_PROFILE "${raw}". Expected "full" or "review-readonly".`);
}

export function runWithMcpContext<T>(ctx: Omit<McpRequestContext, 'correlationId'> & { correlationId?: string }, fn: () => T): T {
  const fullCtx: McpRequestContext = {
    ...ctx,
    correlationId: ctx.correlationId ?? crypto.randomUUID(),
  };
  return requestContextStorage.run(fullCtx, fn);
}

export function currentMcpContext(): McpRequestContext | undefined {
  return requestContextStorage.getStore();
}
