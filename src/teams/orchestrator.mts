// Bounded per-user Teams conversation & tool-calling orchestrator over verified Entra OBO MCP sessions.

import crypto from 'node:crypto';
import type { VerifiedPrincipal } from '../auth/context.mjs';
import type { LlmChatClient, LlmChatMessage, LlmToolDefinition } from './azure-openai.mjs';
import {
  buildReportAdaptiveCard,
  parseReportToolOutput,
  TEAMS_SYSTEM_INSTRUCTIONS,
  type ParsedReportResult,
} from './cards.mjs';
import type { McpBridge, McpToolSchema } from './mcp-bridge.mjs';
import type { BotReplyPayload, ReplyAttachment } from './token-client.mjs';

const WORKBOOK_TOOLS = new Set(['generate-excel-report', 'export-table-to-excel']);

export interface TeamsOrchestratorOptions {
  mcpBridge: McpBridge;
  llmClient: LlmChatClient;
  mcpDomain: string;
  systemInstructions?: string;
  maxToolRounds?: number;
  maxWorkbookCallsPerTurn?: number;
  maxToolResultChars?: number;
  maxHistoryMessages?: number;
  conversationTtlMs?: number;
  maxConversations?: number;
  nowMs?: () => number;
}

interface ConversationRecord {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  lastSeenAtMs: number;
}

export interface OrchestratorTurnResult {
  reply: BotReplyPayload;
  principal: VerifiedPrincipal;
  toolNamesCalled: string[];
  reportIds: string[];
}

function toLlmTools(mcpTools: McpToolSchema[]): LlmToolDefinition[] {
  return mcpTools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

function sanitizeHistoryText(text: string, maxChars = 4000): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
}

/** Coordinates bounded, single-user Teams chat turns against Azure OpenAI and LoopbackMcpBridge. */
export class TeamsOrchestrator {
  private readonly mcpBridge: McpBridge;
  private readonly llmClient: LlmChatClient;
  private readonly mcpOrigin: string;
  private readonly systemInstructions: string;
  private readonly maxToolRounds: number;
  private readonly maxWorkbookCallsPerTurn: number;
  private readonly maxToolResultChars: number;
  private readonly maxHistoryMessages: number;
  private readonly conversationTtlMs: number;
  private readonly maxConversations: number;
  private readonly nowMs: () => number;

  private readonly conversations = new Map<string, ConversationRecord>();

  constructor(options: TeamsOrchestratorOptions) {
    this.mcpBridge = options.mcpBridge;
    this.llmClient = options.llmClient;
    this.mcpOrigin = new URL(options.mcpDomain).origin;
    this.systemInstructions = options.systemInstructions ?? TEAMS_SYSTEM_INSTRUCTIONS;
    this.maxToolRounds = Math.max(1, options.maxToolRounds ?? 6);
    this.maxWorkbookCallsPerTurn = Math.max(1, options.maxWorkbookCallsPerTurn ?? 1);
    this.maxToolResultChars = Math.max(2000, options.maxToolResultChars ?? 24_000);
    this.maxHistoryMessages = Math.max(2, options.maxHistoryMessages ?? 12);
    this.conversationTtlMs = Math.max(60_000, options.conversationTtlMs ?? 30 * 60 * 1000);
    this.maxConversations = Math.max(10, options.maxConversations ?? 200);
    this.nowMs = options.nowMs ?? Date.now;
  }

  private historyKey(principal: VerifiedPrincipal, conversationId: string): string {
    return `${principal.tenantId}:${principal.objectId}:${conversationId}`;
  }

  private loadHistory(key: string): Array<{ role: 'user' | 'assistant'; content: string }> {
    const now = this.nowMs();
    for (const [k, v] of this.conversations) {
      if (now - v.lastSeenAtMs > this.conversationTtlMs) {
        this.conversations.delete(k);
      }
    }
    const entry = this.conversations.get(key);
    if (!entry) return [];
    this.conversations.delete(key);
    this.conversations.set(key, entry);
    return [...entry.messages];
  }

  private saveHistory(key: string, messages: Array<{ role: 'user' | 'assistant'; content: string }>): void {
    const bounded = messages.slice(-this.maxHistoryMessages);
    this.conversations.delete(key);
    while (this.conversations.size >= this.maxConversations) {
      const oldest = this.conversations.keys().next().value;
      if (oldest === undefined) break;
      this.conversations.delete(oldest);
    }
    this.conversations.set(key, {
      messages: bounded,
      lastSeenAtMs: this.nowMs(),
    });
  }

  /** Executes a single Teams message turn strictly as the OBO-verified Entra principal. */
  async runTurn(params: {
    oboAccessToken: string;
    conversationId: string;
    userText: string;
  }): Promise<OrchestratorTurnResult> {
    const correlationId = crypto.randomUUID();
    const trimmedInput = params.userText.trim();
    if (!trimmedInput) {
      throw new Error('Cannot process an empty user message');
    }

    const session = await this.mcpBridge.openSession(params.oboAccessToken);
    const principal = session.principal;
    const convKey = this.historyKey(principal, params.conversationId);
    const toolNamesCalled: string[] = [];
    const generatedReports: ParsedReportResult[] = [];

    try {
      const mcpTools = await session.listTools();
      const llmTools = toLlmTools(mcpTools);
      const history = this.loadHistory(convKey);

      const messages: LlmChatMessage[] = [
        { role: 'system', content: this.systemInstructions },
        ...history,
        { role: 'user', content: trimmedInput },
      ];

      let workbookCalls = 0;
      let finalAnswer = '';

      for (let round = 0; round < this.maxToolRounds; round++) {
        const completion = await this.llmClient.completeChat({
          messages,
          tools: llmTools,
        });

        if (completion.toolCalls.length === 0) {
          finalAnswer = (completion.content ?? '').trim();
          break;
        }

        messages.push({
          role: 'assistant',
          content: completion.content,
          tool_calls: completion.toolCalls,
        });

        for (const call of completion.toolCalls) {
          const toolName = call.function.name;
          toolNamesCalled.push(toolName);

          let toolResultText: string;
          if (WORKBOOK_TOOLS.has(toolName) && workbookCalls >= this.maxWorkbookCallsPerTurn) {
            toolResultText = JSON.stringify({
              ok: false,
              error: 'Only one Excel/PDF report may be generated per turn to protect Tally stability. Ask the user which report to run next.',
            });
          } else {
            let parsedArgs: Record<string, unknown> = {};
            try {
              const rawArgs = JSON.parse(call.function.arguments || '{}');
              if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                parsedArgs = rawArgs as Record<string, unknown>;
              }
            } catch {
              toolResultText = JSON.stringify({ ok: false, error: 'Malformed tool arguments JSON' });
              messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultText });
              continue;
            }

            if (WORKBOOK_TOOLS.has(toolName)) {
              workbookCalls += 1;
            }

            const result = await session.callTool(toolName, parsedArgs);
            if (!result.isError && WORKBOOK_TOOLS.has(toolName)) {
              const parsedReport = parseReportToolOutput(result.text, this.mcpOrigin);
              if (parsedReport) {
                generatedReports.push(parsedReport);
              }
            }

            toolResultText = result.text.length > this.maxToolResultChars
              ? `${result.text.slice(0, this.maxToolResultChars)}\n...[truncated]`
              : result.text;
          }

          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolResultText || '{}',
          });
        }
      }

      if (!finalAnswer) {
        finalAnswer = 'I gathered the requested data, but reached the step limit for one message. Please ask a more specific follow-up question.';
      }

      this.saveHistory(convKey, [
        ...history,
        { role: 'user', content: sanitizeHistoryText(trimmedInput) },
        { role: 'assistant', content: sanitizeHistoryText(finalAnswer) },
      ]);

      const attachments: ReplyAttachment[] = generatedReports.map(buildReportAdaptiveCard);
      const reportIds = generatedReports.map(r => r.reportId);

      // Metadata-only audit line (zero prompt text, financial figures, or tokens).
      console.log(
        `[teams-audit] correlationId=${correlationId} tenant=${principal.tenantId} oid=${principal.objectId} tools=${toolNamesCalled.join(',') || 'none'} reports=${reportIds.join(',') || 'none'} ok=true`,
      );

      return {
        reply: {
          text: finalAnswer,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
        principal,
        toolNamesCalled,
        reportIds,
      };
    } catch (err) {
      console.error(
        `[teams-audit] correlationId=${correlationId} tenant=${principal.tenantId} oid=${principal.objectId} tools=${toolNamesCalled.join(',') || 'none'} ok=false error=${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      await session.close();
    }
  }
}
