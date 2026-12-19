// Azure OpenAI / Microsoft Foundry Chat Completions client for Teams tool orchestration.
//
// Uses injected `this.fetchImpl` (never bare global fetch) so outbound calls stay isolated in tests
// and all financial chat messages stay strictly inside Matrix3D's Azure subscription boundary.

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type LlmChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface LlmCompletionResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
}

export interface LlmChatClient {
  completeChat(params: {
    messages: LlmChatMessage[];
    tools: LlmToolDefinition[];
  }): Promise<LlmCompletionResponse>;
}

export interface AzureOpenAiClientOptions {
  endpoint: string;
  deployment: string;
  apiVersion?: string;
  apiKey?: string;
  /** Optional Entra Bearer token provider (used when Managed Identity / token auth is preferred over API keys). */
  bearerTokenProvider?: () => Promise<string>;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** Injectable HTTP implementation (for unit tests without network calls). */
  fetchImpl?: typeof fetch;
}

/** Zero-dependency Azure OpenAI / Microsoft Foundry tool-calling client. */
export class AzureOpenAiClient implements LlmChatClient {
  private readonly url: string;
  private readonly apiKey?: string;
  private readonly bearerTokenProvider?: () => Promise<string>;
  private readonly deployment: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AzureOpenAiClientOptions) {
    const endpoint = options.endpoint.trim().replace(/\/+$/, '');
    const deployment = options.deployment.trim();
    const apiVersion = (options.apiVersion ?? '2024-10-21').trim();
    const apiKey = options.apiKey?.trim() || undefined;

    if (!endpoint || !deployment) {
      throw new Error('AzureOpenAiClient requires AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_DEPLOYMENT.');
    }
    if (!apiKey && !options.bearerTokenProvider) {
      throw new Error('AzureOpenAiClient requires AZURE_OPENAI_API_KEY or bearerTokenProvider.');
    }

    const parsed = new URL(endpoint);
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !isLoopback && !options.fetchImpl) {
      throw new Error('AZURE_OPENAI_ENDPOINT must use HTTPS.');
    }

    this.deployment = deployment;
    this.url = endpoint.endsWith('/chat/completions')
      ? `${endpoint}${endpoint.includes('?') ? '' : `?api-version=${encodeURIComponent(apiVersion)}`}`
      : `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`;
    this.apiKey = apiKey;
    this.bearerTokenProvider = options.bearerTokenProvider;
    this.timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000);
    this.maxTokens = Math.max(256, options.maxTokens ?? 1800);
    this.temperature = options.temperature ?? 0.1;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async completeChat(params: {
    messages: LlmChatMessage[];
    tools: LlmToolDefinition[];
  }): Promise<LlmCompletionResponse> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.apiKey) {
      headers['api-key'] = this.apiKey;
    } else if (this.bearerTokenProvider) {
      headers['Authorization'] = `Bearer ${await this.bearerTokenProvider()}`;
    }

    const body: Record<string, unknown> = {
      model: this.deployment,
      messages: params.messages,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    };
    if (params.tools.length > 0) {
      body.tools = params.tools;
      body.tool_choice = 'auto';
    }

    const resp = await this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!resp.ok) {
      throw new Error(`Azure OpenAI request failed with HTTP ${resp.status}`);
    }

    const payload = await resp.json() as {
      choices?: Array<{
        message?: {
          content?: unknown;
          tool_calls?: Array<{
            id?: unknown;
            type?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          }>;
        };
      }>;
    };

    const msg = payload.choices?.[0]?.message;
    if (!msg) {
      throw new Error('Azure OpenAI response contained no choices');
    }

    const content = typeof msg.content === 'string' ? msg.content : null;
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const toolCalls: LlmToolCall[] = [];
    for (const tc of rawToolCalls) {
      const id = typeof tc.id === 'string' ? tc.id.trim() : '';
      const name = typeof tc.function?.name === 'string' ? tc.function.name.trim() : '';
      const args = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '{}';
      if (id && name) {
        toolCalls.push({ id, type: 'function', function: { name, arguments: args } });
      }
    }

    return { content, toolCalls };
  }
}
