// Verified-principal in-process MCP session bridge for Microsoft Teams OBO requests.
//
// Reuses `EntraJwtVerifier`, `registerMcpServer`, `AccessPolicy`, `ReportStore`, `runWithMcpContext`,
// and `InMemoryTransport` directly inside this codebase so every Teams chat turn goes through the
// exact same Entra JWT check, policy filter, ownerOid report isolation, and FIFO Tally XML queue.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  runWithMcpContext,
  type CompanyAuthorizer,
  type McpProfile,
  type VerifiedPrincipal,
} from '../auth/context.mjs';
import type { EntraJwtVerifier } from '../auth/entra.mjs';
import { registerMcpServer } from '../mcp.mjs';
import type { ReportDownloadAuthMode, ReportStore } from '../reports/store.mjs';

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallOutput {
  isError: boolean;
  text: string;
}

export interface PrincipalMcpSession {
  readonly principal: VerifiedPrincipal;
  listTools(): Promise<McpToolSchema[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallOutput>;
  close(): Promise<void>;
}

export interface McpBridge {
  openSession(oboAccessToken: string): Promise<PrincipalMcpSession>;
}

export interface LoopbackMcpBridgeOptions {
  entraVerifier: EntraJwtVerifier;
  reportStore: ReportStore;
  mcpDomain: string;
  mcpProfile: McpProfile;
  downloadAuthMode: ReportDownloadAuthMode;
  accessPolicy?: CompanyAuthorizer;
  redactAudit: boolean;
  registerServer?: typeof registerMcpServer;
}

/** Opens an Entra-verified, subject-bound MCP SDK session for an OBO user token. */
export class LoopbackMcpBridge implements McpBridge {
  private readonly entraVerifier: EntraJwtVerifier;
  private readonly reportStore: ReportStore;
  private readonly mcpDomain: string;
  private readonly mcpProfile: McpProfile;
  private readonly downloadAuthMode: ReportDownloadAuthMode;
  private readonly accessPolicy?: CompanyAuthorizer;
  private readonly redactAudit: boolean;
  private readonly registerServer: typeof registerMcpServer;

  constructor(options: LoopbackMcpBridgeOptions) {
    this.entraVerifier = options.entraVerifier;
    this.reportStore = options.reportStore;
    this.mcpDomain = options.mcpDomain;
    this.mcpProfile = options.mcpProfile;
    this.downloadAuthMode = options.downloadAuthMode;
    this.accessPolicy = options.accessPolicy;
    this.redactAudit = options.redactAudit;
    this.registerServer = options.registerServer ?? registerMcpServer;
  }

  async openSession(oboAccessToken: string): Promise<PrincipalMcpSession> {
    const verified = await this.entraVerifier.verifyToken(oboAccessToken);
    if (!verified.ok) {
      throw new Error(`OBO token verification failed: ${verified.error}`);
    }
    const principal = verified.principal;

    const server = await this.registerServer({
      reportStore: this.reportStore,
      mcpDomain: this.mcpDomain,
      downloadAuthMode: this.downloadAuthMode,
      profile: this.mcpProfile,
      principal,
      policy: this.accessPolicy,
      redactAudit: this.redactAudit,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'matrix3d-teams-bridge', version: '1.0.0' });

    const runScoped = <T,>(fn: () => Promise<T>): Promise<T> => runWithMcpContext(
      {
        profile: this.mcpProfile,
        principal,
        policy: this.accessPolicy,
        redactAudit: this.redactAudit,
      },
      fn,
    );

    await runScoped(() => Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]));

    return {
      principal,
      listTools: async () => {
        const res = await runScoped(() => client.listTools());
        return res.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
        }));
      },
      callTool: async (name: string, args: Record<string, unknown>) => {
        const res = await runScoped(() => client.callTool({ name, arguments: args })) as {
          isError?: boolean;
          content?: Array<{ type?: string; text?: string }>;
        };
        const textParts = Array.isArray(res.content)
          ? res.content
              .filter(c => c && c.type === 'text' && typeof c.text === 'string')
              .map(c => c.text as string)
          : [];
        return {
          isError: Boolean(res.isError),
          text: textParts.join('\n'),
        };
      },
      close: async () => {
        await Promise.allSettled([client.close(), server.close()]);
      },
    };
  }
}
