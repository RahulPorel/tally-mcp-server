// Express webhook handler for Azure Bot Service -> Microsoft Teams SSO -> Entra OBO -> MCP.
//
// Handles:
//   - Bot Framework JWT + tenant + channel + serviceUrl verification
//   - Silent Teams SSO `signin/tokenExchange` and magic-code `signin/verifyState` invokes
//   - Pending message replay after automatic SSO completion (zero user prompt when consented)
//   - Non-blocking HTTP 202 acknowledgement with deterministic `waitForIdle()` tracking for tests

import crypto from 'node:crypto';
import type express from 'express';
import type { EntraOboClient } from '../auth/entra-obo.mjs';
import {
  validateTeamsActivity,
  type BotFrameworkAuth,
  type TeamsActivity,
} from './bot-auth.mjs';
import type { TeamsOrchestrator } from './orchestrator.mjs';
import {
  buildOAuthPromptAttachment,
  extractTokenExchangeInvoke,
  type BotFrameworkClient,
} from './token-client.mjs';

export interface TeamsBotHandlerOptions {
  botAuth: BotFrameworkAuth;
  tokenClient: BotFrameworkClient;
  entraObo: EntraOboClient;
  orchestrator: TeamsOrchestrator;
  pendingTurnTtlMs?: number;
  nowMs?: () => number;
}

export interface TeamsBotHandler {
  handleRequest: (req: express.Request, res: express.Response) => Promise<void>;
  waitForIdle: () => Promise<void>;
  close: () => void;
}

interface PendingTurn {
  activity: TeamsActivity;
  userText: string;
  createdAtMs: number;
}

const MAX_PENDING_TURNS = 500;
const EXCHANGE_DEDUPE_TTL_MS = 60_000;

function stripTeamsMentions(text: string): string {
  return text.replace(/<at>[^<]*<\/at>/gi, ' ').replace(/\s+/g, ' ').trim();
}

export function createTeamsBotHandler(options: TeamsBotHandlerOptions): TeamsBotHandler {
  const { botAuth, tokenClient, entraObo, orchestrator } = options;
  const pendingTurnTtlMs = Math.max(10_000, options.pendingTurnTtlMs ?? 120_000);
  const nowMs = options.nowMs ?? Date.now;

  const pendingTurns = new Map<string, PendingTurn>();
  const seenExchangeIds = new Map<string, number>();
  const activeTurns = new Set<Promise<void>>();
  let closed = false;

  const userKey = (tenantId: string, userId: string): string => `${tenantId}:${userId}`;

  const pruneMaps = () => {
    const now = nowMs();
    for (const [k, v] of pendingTurns) {
      if (now - v.createdAtMs > pendingTurnTtlMs) pendingTurns.delete(k);
    }
    for (const [k, seenAt] of seenExchangeIds) {
      if (now - seenAt > EXCHANGE_DEDUPE_TTL_MS) seenExchangeIds.delete(k);
    }
  };

  const storePendingTurn = (key: string, pending: PendingTurn) => {
    pruneMaps();
    pendingTurns.delete(key);
    while (pendingTurns.size >= MAX_PENDING_TURNS) {
      const oldest = pendingTurns.keys().next().value;
      if (oldest === undefined) break;
      pendingTurns.delete(oldest);
    }
    pendingTurns.set(key, pending);
  };

  const trackTurn = (promise: Promise<void>) => {
    if (closed) return;
    const wrapped = promise.finally(() => {
      activeTurns.delete(wrapped);
    });
    activeTurns.add(wrapped);
  };

  const sendOAuthChallenge = async (activity: TeamsActivity, pendingKey: string, userText: string) => {
    storePendingTurn(pendingKey, {
      activity,
      userText,
      createdAtMs: nowMs(),
    });
    const { signInLink, exchangeId } = await tokenClient.getSignInResource(activity);
    await tokenClient.replyToActivity(activity, {
      attachments: [
        buildOAuthPromptAttachment({
          connectionName: tokenClient.oauthConnectionName,
          tokenExchangeUri: tokenClient.tokenExchangeUri,
          exchangeId: exchangeId || crypto.randomUUID(),
          signInLink,
        }),
      ],
    });
  };

  const executeWithObo = async (activity: TeamsActivity, userText: string, oboAccessToken: string) => {
    try {
      await tokenClient.sendTypingIndicator(activity);
      const result = await orchestrator.runTurn({
        oboAccessToken,
        conversationId: activity.conversation.id,
        userText,
      });
      await tokenClient.replyToActivity(activity, result.reply);
    } catch (err) {
      console.error(`[teams] turn execution failed: ${err instanceof Error ? err.message : String(err)}`);
      try {
        await tokenClient.replyToActivity(activity, {
          text: 'I could not complete that request right now. Please try again in a moment.',
        });
      } catch {
        // Ignore secondary reply errors.
      }
    }
  };

  const processMessageTurn = async (activity: TeamsActivity, tenantId: string, userText: string) => {
    const key = userKey(tenantId, activity.from.id);
    try {
      const cachedSsoToken = await tokenClient.getUserToken(activity.from.id, activity.channelId);
      if (!cachedSsoToken) {
        await sendOAuthChallenge(activity, key, userText);
        return;
      }
      const obo = await entraObo.exchangeSsoToken(cachedSsoToken);
      if (!obo.ok) {
        if (obo.interactionRequired) {
          await sendOAuthChallenge(activity, key, userText);
          return;
        }
        await tokenClient.replyToActivity(activity, {
          text: 'Your Microsoft 365 sign-in session could not be verified. Please try again in a moment or contact your administrator.',
        });
        return;
      }
      await executeWithObo(activity, userText, obo.accessToken);
    } catch (err) {
      console.error(`[teams] token lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      try {
        await tokenClient.replyToActivity(activity, {
          text: 'I could not complete that request right now. Please try again in a moment.',
        });
      } catch {
        // Ignore secondary reply errors.
      }
    }
  };

  const handleRequest = async (req: express.Request, res: express.Response): Promise<void> => {
    const jwtCheck = await botAuth.verifyBearerHeader(req.headers['authorization']);
    if (!jwtCheck.ok) {
      res.status(401).json({ error: 'Unauthorized Bot Framework request' });
      return;
    }

    const actCheck = validateTeamsActivity(
      req.body,
      botAuth.tenantId,
      botAuth.allowLoopbackServiceUrlForTests,
    );
    if (!actCheck.ok) {
      res.status(actCheck.status).json({ error: actCheck.error });
      return;
    }

    const { activity, tenantId } = actCheck;
    const key = userKey(tenantId, activity.from.id);

    if (activity.type === 'invoke') {
      const tokenExchange = extractTokenExchangeInvoke(activity);
      if (tokenExchange) {
        if (tokenExchange.connectionName !== tokenClient.oauthConnectionName) {
          res.status(412).json({
            id: tokenExchange.id,
            connectionName: tokenExchange.connectionName,
            failureDetail: 'OAuth connection mismatch',
          });
          return;
        }

        pruneMaps();
        const dedupeKey = `${tenantId}:${activity.from.id}:${tokenExchange.id}`;
        if (seenExchangeIds.has(dedupeKey)) {
          res.status(200).json({});
          return;
        }

        const obo = await entraObo.exchangeSsoToken(tokenExchange.token);
        if (!obo.ok) {
          const status = obo.interactionRequired ? 412 : obo.status;
          res.status(status).json({
            id: tokenExchange.id,
            connectionName: tokenExchange.connectionName,
            failureDetail: obo.error,
          });
          return;
        }

        seenExchangeIds.set(dedupeKey, nowMs());
        void tokenClient
          .exchangeUserToken(activity.from.id, activity.channelId, tokenExchange.token)
          .catch(() => undefined);

        const pending = pendingTurns.get(key);
        pendingTurns.delete(key);

        res.status(200).json({});

        if (pending && nowMs() - pending.createdAtMs <= pendingTurnTtlMs) {
          trackTurn(executeWithObo(pending.activity, pending.userText, obo.accessToken));
        }
        return;
      }

      if (activity.name === 'signin/verifyState') {
        const val = activity.value && typeof activity.value === 'object'
          ? (activity.value as Record<string, unknown>)
          : null;
        const magicCode = typeof val?.state === 'string' ? val.state.trim() : '';
        const ssoToken = await tokenClient.getUserToken(activity.from.id, activity.channelId, magicCode || undefined);
        if (!ssoToken) {
          res.status(412).json({ error: 'Verification state did not yield a valid token' });
          return;
        }
        const obo = await entraObo.exchangeSsoToken(ssoToken);
        if (!obo.ok) {
          res.status(412).json({ error: obo.error });
          return;
        }
        const pending = pendingTurns.get(key);
        pendingTurns.delete(key);
        res.status(200).json({});
        if (pending && nowMs() - pending.createdAtMs <= pendingTurnTtlMs) {
          trackTurn(executeWithObo(pending.activity, pending.userText, obo.accessToken));
        }
        return;
      }

      res.status(200).json({});
      return;
    }

    if (activity.type === 'conversationUpdate') {
      const membersAdded = Array.isArray((activity as unknown as { membersAdded?: unknown[] }).membersAdded)
        ? ((activity as unknown as { membersAdded: Array<{ id?: string }> }).membersAdded)
        : [];
      const botJoined = activity.recipient?.id
        ? membersAdded.some(m => m?.id === activity.recipient?.id)
        : false;
      res.status(200).json({ ok: true });
      if (botJoined) {
        trackTurn(
          tokenClient
            .replyToActivity(activity, {
              text: "Hello! I'm **Matrix3D Tally Assistant**. Say **Hi** to see available Tally companies, or ask for Profit & Loss, Trial Balance, Debtors Ageing, Cash Flow, or GST reports.",
            })
            .catch(() => undefined),
        );
      }
      return;
    }

    if (activity.type === 'message') {
      const userText = stripTeamsMentions(activity.text ?? '');
      if (!userText) {
        res.status(200).json({ ok: true });
        return;
      }
      res.status(202).json({ ok: true });
      trackTurn(processMessageTurn(activity, tenantId, userText));
      return;
    }

    res.status(200).json({ ok: true });
  };

  const waitForIdle = async () => {
    while (activeTurns.size > 0) {
      await Promise.allSettled([...activeTurns]);
    }
  };

  const close = () => {
    closed = true;
    pendingTurns.clear();
    seenExchangeIds.clear();
  };

  return { handleRequest, waitForIdle, close };
}
