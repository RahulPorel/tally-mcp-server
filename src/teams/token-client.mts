// Microsoft Bot Framework User Token & Connector REST client for Teams SSO.
//
// Communicates solely over `this.fetchImpl` with:
//   1. Entra client_credentials token endpoint (`https://api.botframework.com/.default`)
//   2. Bot Framework Token Service (`token.botframework.com`) for UserToken / SignInResource
//   3. Teams Connector `serviceUrl` for posting messages, typing indicators, and OAuth/Adaptive Cards

import type { TeamsActivity } from './bot-auth.mjs';

export interface BotFrameworkClientOptions {
  tenantId: string;
  botAppId: string;
  botAppSecret: string;
  oauthConnectionName: string;
  tokenExchangeUri: string;
  /** Override token endpoint (defaults to single-tenant Entra v2.0 token URL). */
  botTokenEndpoint?: string;
  /** Override Bot Framework User Token API base URL (defaults to https://token.botframework.com). */
  tokenApiBaseUrl?: string;
  /** Injectable HTTP implementation (used in isolated tests without outbound network). */
  fetchImpl?: typeof fetch;
  /** Injectable clock in ms. */
  nowMs?: () => number;
}

export interface ReplyAttachment {
  contentType: string;
  content: unknown;
}

export interface BotReplyPayload {
  text?: string;
  attachments?: ReplyAttachment[];
  inputHint?: 'acceptingInput' | 'ignoringInput' | 'expectingInput';
}

export interface TokenExchangeInvokeValue {
  id: string;
  connectionName: string;
  token: string;
}

/** Extracts Teams `signin/tokenExchange` payload when present and valid. */
export function extractTokenExchangeInvoke(activity: TeamsActivity): TokenExchangeInvokeValue | undefined {
  if (activity.type !== 'invoke' || activity.name !== 'signin/tokenExchange') {
    return undefined;
  }
  const value = activity.value && typeof activity.value === 'object'
    ? (activity.value as Record<string, unknown>)
    : null;
  if (!value) return undefined;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const connectionName = typeof value.connectionName === 'string' ? value.connectionName.trim() : '';
  const token = typeof value.token === 'string' ? value.token.trim() : '';
  if (!id || !connectionName || !token) return undefined;
  return { id, connectionName, token };
}

/** Builds a Teams OAuthCard attachment triggering silent `signin/tokenExchange` SSO first. */
export function buildOAuthPromptAttachment(options: {
  connectionName: string;
  tokenExchangeUri: string;
  exchangeId: string;
  signInLink: string;
  promptText?: string;
}): ReplyAttachment {
  return {
    contentType: 'application/vnd.microsoft.card.oauth',
    content: {
      connectionName: options.connectionName,
      text: options.promptText ?? 'Connecting your Microsoft 365 account to Matrix3D Tally...',
      tokenExchangeResource: {
        id: options.exchangeId,
        uri: options.tokenExchangeUri,
      },
      buttons: [
        {
          type: 'signin',
          title: 'Sign in with Microsoft 365',
          value: options.signInLink,
        },
      ],
    },
  };
}

/** Outbound Bot Framework Connector + User Token REST client (zero secret logging). */
export class BotFrameworkClient {
  readonly oauthConnectionName: string;
  readonly tokenExchangeUri: string;

  private readonly botAppId: string;
  private readonly botAppSecret: string;
  private readonly botTokenEndpoint: string;
  private readonly tokenApiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private cachedAppToken?: { token: string; expiresAtMs: number };
  private inflightAppToken?: Promise<string>;

  constructor(options: BotFrameworkClientOptions) {
    const tenantId = options.tenantId.trim();
    const botAppId = options.botAppId.trim();
    const botAppSecret = options.botAppSecret;
    if (!tenantId || !botAppId || !botAppSecret) {
      throw new Error('BotFrameworkClient requires tenantId, botAppId, and botAppSecret.');
    }
    this.botAppId = botAppId;
    this.botAppSecret = botAppSecret;
    this.oauthConnectionName = options.oauthConnectionName.trim() || 'Matrix3DTeamsSSO';
    this.tokenExchangeUri = options.tokenExchangeUri.trim() || `api://botid-${botAppId}`;
    this.botTokenEndpoint = (options.botTokenEndpoint
      ?? `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`).trim();
    this.tokenApiBaseUrl = (options.tokenApiBaseUrl ?? 'https://token.botframework.com').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
  }

  /** Acquires and caches a Bot Connector client_credentials access token (`api.botframework.com/.default`). */
  async getBotAccessToken(): Promise<string> {
    const now = this.nowMs();
    if (this.cachedAppToken && this.cachedAppToken.expiresAtMs - 120_000 > now) {
      return this.cachedAppToken.token;
    }
    if (this.inflightAppToken) return this.inflightAppToken;

    this.inflightAppToken = (async () => {
      const resp = await this.fetchImpl(this.botTokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: this.botAppId,
          client_secret: this.botAppSecret,
          grant_type: 'client_credentials',
          scope: 'https://api.botframework.com/.default',
        }).toString(),
      });
      if (!resp.ok) {
        throw new Error(`Bot Framework app token request failed with HTTP ${resp.status}`);
      }
      const data = await resp.json() as { access_token?: unknown; expires_in?: unknown };
      const token = typeof data.access_token === 'string' ? data.access_token.trim() : '';
      if (!token) {
        throw new Error('Bot Framework app token response omitted access_token');
      }
      const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : 3600;
      this.cachedAppToken = { token, expiresAtMs: this.nowMs() + expiresIn * 1000 };
      return token;
    })();

    try {
      return await this.inflightAppToken;
    } finally {
      this.inflightAppToken = undefined;
    }
  }

  /** Checks Bot Framework Token Service for an existing cached Teams SSO token for this user. */
  async getUserToken(userId: string, channelId = 'msteams', magicCode?: string): Promise<string | undefined> {
    const bearer = await this.getBotAccessToken();
    const params = new URLSearchParams({
      userId,
      connectionName: this.oauthConnectionName,
      channelId,
    });
    if (magicCode) params.set('code', magicCode);

    const resp = await this.fetchImpl(`${this.tokenApiBaseUrl}/api/usertoken/GetToken?${params.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: 'application/json',
      },
    });
    if (resp.status === 404 || resp.status === 204) return undefined;
    if (!resp.ok) return undefined;
    const data = await resp.json().catch(() => ({})) as { token?: unknown };
    return typeof data.token === 'string' && data.token.trim() ? data.token.trim() : undefined;
  }

  /** Synchronizes an exchanged SSO token into Bot Framework User Token cache when available. */
  async exchangeUserToken(userId: string, channelId: string, ssoToken: string): Promise<void> {
    const bearer = await this.getBotAccessToken();
    const params = new URLSearchParams({
      userId,
      connectionName: this.oauthConnectionName,
      channelId,
    });
    const resp = await this.fetchImpl(`${this.tokenApiBaseUrl}/api/usertoken/exchange?${params.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ token: ssoToken }),
    });
    // Non-fatal if Azure Bot Token Service isn't holding session yet; EntraOboClient remains authoritative.
    if (!resp.ok && resp.status >= 500) {
      throw new Error(`Bot Framework token sync returned HTTP ${resp.status}`);
    }
  }

  /** Fetches the Bot Framework OAuth Sign-In resource (signInLink + tokenExchangeResource). */
  async getSignInResource(activity: TeamsActivity): Promise<{ signInLink: string; exchangeId: string }> {
    const bearer = await this.getBotAccessToken();
    const statePayload = {
      ConnectionName: this.oauthConnectionName,
      Conversation: {
        ActivityId: activity.id,
        Bot: activity.recipient ?? { id: this.botAppId },
        ChannelId: activity.channelId,
        Conversation: { id: activity.conversation.id },
        ServiceUrl: activity.serviceUrl,
        User: { id: activity.from.id },
      },
    };
    const stateB64 = Buffer.from(JSON.stringify(statePayload), 'utf8').toString('base64');
    const params = new URLSearchParams({ state: stateB64 });

    try {
      const resp = await this.fetchImpl(`${this.tokenApiBaseUrl}/api/botsignin/GetSignInResource?${params.toString()}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: 'application/json',
        },
      });
      if (resp.ok) {
        const data = await resp.json() as {
          signInLink?: unknown;
          tokenExchangeResource?: { id?: unknown };
        };
        const signInLink = typeof data.signInLink === 'string' && data.signInLink.trim()
          ? data.signInLink.trim()
          : '';
        const exchangeId = typeof data.tokenExchangeResource?.id === 'string' && data.tokenExchangeResource.id.trim()
          ? data.tokenExchangeResource.id.trim()
          : `${activity.conversation.id}:${activity.id ?? Date.now()}`;
        if (signInLink) return { signInLink, exchangeId };
      }
    } catch {
      // Fall back cleanly if sign-in resource lookup failed transiently.
    }

    return {
      signInLink: `${this.tokenApiBaseUrl}/api/oauthsignin?state=${encodeURIComponent(stateB64)}`,
      exchangeId: `${activity.conversation.id}:${activity.id ?? this.nowMs()}`,
    };
  }

  /** Sends a Teams typing activity so the user sees immediate responsiveness during Tally calls. */
  async sendTypingIndicator(activity: TeamsActivity): Promise<void> {
    const base = activity.serviceUrl.replace(/\/+$/, '');
    const convId = encodeURIComponent(activity.conversation.id);
    const url = `${base}/v3/conversations/${convId}/activities`;
    const bearer = await this.getBotAccessToken();
    try {
      await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'typing',
          from: activity.recipient,
          recipient: { id: activity.from.id, name: activity.from.name },
          conversation: { id: activity.conversation.id },
        }),
      });
    } catch {
      // Typing indicator failure must never abort message handling.
    }
  }

  /** Posts a message / Adaptive Card reply back to the originating Microsoft Teams conversation. */
  async replyToActivity(activity: TeamsActivity, reply: BotReplyPayload): Promise<void> {
    const base = activity.serviceUrl.replace(/\/+$/, '');
    const convId = encodeURIComponent(activity.conversation.id);
    const actId = activity.id ? `/${encodeURIComponent(activity.id)}` : '';
    const url = `${base}/v3/conversations/${convId}/activities${actId}`;
    const bearer = await this.getBotAccessToken();

    const body: Record<string, unknown> = {
      type: 'message',
      from: activity.recipient,
      recipient: { id: activity.from.id, name: activity.from.name },
      conversation: { id: activity.conversation.id },
      replyToId: activity.id,
      textFormat: 'markdown',
    };
    if (typeof reply.text === 'string' && reply.text.length > 0) {
      body.text = reply.text;
    }
    if (Array.isArray(reply.attachments) && reply.attachments.length > 0) {
      body.attachments = reply.attachments;
    }
    if (reply.inputHint) {
      body.inputHint = reply.inputHint;
    }

    const resp = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(`Bot Framework replyToActivity failed with HTTP ${resp.status}`);
    }
  }
}
