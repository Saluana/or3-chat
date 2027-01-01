/**
 * What the app and the server say to each other about cloud agents, under `/api/agents/cloud`.
 * Everything belongs to the signed-in owner and the open workspace. Secrets only ever go in, never out.
 */
import { z } from 'zod';
import { toolReview } from './agent-tools';
import { attachmentInfo, attachments, MAX_FILES, replyInfo } from './attachments';

export const CLOUD_TEXT_BYTES = 16 * 1024;
export const CLOUD_PAGE_SIZE = 25;
export const CLOUD_INVITE_MS = 10 * 60_000;

/** Counted the way it is stored. Only used to check for emptiness, never to change what was written. */
export const isCloudText = (text: string) =>
    text.trim().length > 0 && new TextEncoder().encode(text).length <= CLOUD_TEXT_BYTES;
const text = z.string().refine(isCloudText);
const id = z.string().min(1).max(128).regex(/^[\w-]+$/);

export const cloudProvider = z.enum(['grok', 'chatgpt', 'muse']);
export type CloudProvider = z.infer<typeof cloudProvider>;

/** Only what the first release can really do. Later modules add theirs here. */
export const cloudCapability = z.enum(['inbox.read', 'inbox.reply']);
export type CloudCapability = z.infer<typeof cloudCapability>;

/**
 * pending: invited, nobody has signed in yet. confirm: an agent signed in and the owner must say it is theirs.
 * testing: waiting for the answer to a test message. active: connected. revoked: disconnected, history kept.
 */
export const cloudAgentStatus = z.enum(['pending', 'confirm', 'testing', 'active', 'revoked']);
export type CloudAgentStatus = z.infer<typeof cloudAgentStatus>;

export const cloudAgent = z.strictObject({
    id,
    provider: cloudProvider,
    name: z.string(),
    status: cloudAgentStatus,
    capabilities: z.array(cloudCapability),
    /** How the agent hears about a message. A routine that has no address yet says so with `ready: false`. */
    delivery: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('routine'), ready: z.boolean() }),
        z.strictObject({ kind: z.literal('events'), ready: z.boolean() }),
        z.strictObject({ kind: z.literal('manual') }),
        z.strictObject({ kind: z.literal('hook'), ready: z.boolean(), url: z.string().url() }),
        z.strictObject({ kind: z.literal('scheduled'), intervalSeconds: z.number().int().positive() }),
    ]),
    /** Shown on both sides while `confirm`, so the owner can compare them. */
    challenge: z.string().optional(),
    inviteExpiresAt: z.number().optional(),
    accessExpiresAt: z.number().optional(),
    createdAt: z.number(),
    lastContactAt: z.number().optional(),
    lastBackupAt: z.number().optional(),
    tools: z.literal(true).optional(),
    revision: z.number().int().nonnegative().optional(),
});
export type CloudAgent = z.infer<typeof cloudAgent>;

/** `GET /api/agents/cloud` */
export const cloudAgentsState = z.strictObject({
    /** Why nothing can be connected here, for the owner. Absent when it works. */
    unavailable: z.enum(['off', 'no_https', 'no_store', 'no_sign_in']).optional(),
    /** Providers that may be offered now. `trial`: not proven end to end yet, and labelled so. */
    providers: z.array(z.strictObject({
        provider: cloudProvider, trial: z.boolean(),
        /** Public connection details. Showing them starts no invitation or timer. */
        setup: z.strictObject({ endpoint: z.url(), clientId: z.string() }).optional(),
    })),
    agents: z.array(cloudAgent),
});
export type CloudAgentsState = z.infer<typeof cloudAgentsState>;

export const connectInbox = z.strictObject({
    uid: z.string().min(1).max(256), provider: cloudProvider,
    owner: z.string().min(1), workspace: z.string().min(1), name: z.string().trim().min(1).max(80),
});
export type ConnectInbox = z.infer<typeof connectInbox>;

/** `POST /api/agents/cloud` starts an invitation. The code works once, and only to pair. */
export const createCloudAgent = z.strictObject({ provider: cloudProvider, name: z.string().trim().min(1).max(80) });
export const cloudInvitation = z.strictObject({
    agent: cloudAgent, clientId: z.string().optional(), code: z.string(), endpoint: z.url(), expiresAt: z.number(),
});
export type CloudInvitation = z.infer<typeof cloudInvitation>;

/** `POST /api/agents/cloud/:id/confirm`: "yes, this is my agent". Sends the test message. */
export const confirmCloudAgent = z.strictObject({ challenge: z.string().min(1).max(64) });

/** `PUT /api/agents/cloud/:id/routine`: the private address and key of the agent's routine. */
export const setCloudRoutine = z.strictObject({ url: z.url().max(2048), key: z.string().min(1).max(4096) });

/**
 * queued: kept here, not read yet. fetched: the agent read it, which proves nothing about what it did.
 * replied: answered. stopped: the owner stopped waiting; a late answer still lands on this turn.
 */
export const cloudTurnState = z.enum(['queued', 'fetched', 'replied', 'stopped']);
export const cloudTurn = z.strictObject({
    requestId: id,
    clientId: id,
    text: z.string(),
    attachments: z.array(attachmentInfo).max(MAX_FILES).optional(),
    state: cloudTurnState,
    /** How the wake-up went. `uncertain` is never tried again by itself. */
    alert: z.enum(['none', 'waiting', 'accepted', 'failed', 'uncertain']),
    createdAt: z.number(),
    tools: z.array(toolReview).optional(),
    readAt: z.number().int().positive().optional(),
    /** Stable order in the chat. Not the same as the change cursor. */
    order: z.number().int(),
    reply: z.strictObject({
        text: z.string(), at: z.number(), late: z.boolean(),
        attachments: z.array(replyInfo).max(MAX_FILES).optional(),
    }).optional(),
});
export type CloudTurn = z.infer<typeof cloudTurn>;

/**
 * `GET /api/agents/cloud/:id/turns`: `?before=` pages back through the chat, `?after=` returns what changed.
 * `reset`: that cursor is no longer good, so load the pages again.
 */
export const cloudTurnsPage = z.strictObject({
    turns: z.array(cloudTurn).max(CLOUD_PAGE_SIZE),
    // Evaluated on every page poll, including those without turn changes.
    museRecovery: z.strictObject({ requestId: id, stalled: z.boolean() }).optional(),
    /** Pass back as `after`. Always present. */
    cursor: z.string(),
    /** Pass back as `before`. Absent when there is nothing older. */
    older: z.string().optional(),
    /** More changes are waiting after this page. */
    more: z.boolean(),
    reset: z.boolean().optional(),
});
export type CloudTurnsPage = z.infer<typeof cloudTurnsPage>;

/**
 * `POST /api/agents/cloud/:id/turns`. The same `clientId` with the same text and files answers with the first receipt.
 * `GET /api/agents/cloud/:id/turns/:clientId` finds out what happened to a send that got no answer.
 * `POST /api/agents/cloud/:id/turns/:requestId/stop` stops waiting.
 * `POST /api/agents/cloud/:id/turns/:requestId/retry` re-signals only a stalled Muse turn.
 * `DELETE /api/agents/cloud/:id/setup` cancels an unfinished setup only. Activation wins a race with cancellation.
 * `DELETE /api/agents/cloud/:id` disconnects and keeps the chat. `DELETE /api/agents/cloud/:id/history` deletes it.
 */
export const sendCloudTurn = z.strictObject({
    clientId: id, text: z.union([text, z.literal('')]), attachments: attachments.optional(),
}).refine(turn => turn.text !== '' || !!turn.attachments?.length);

/** `data.code` of a refused request. */
export const cloudError = z.enum([
    'invalid', 'too_long', 'waiting', 'conflict', 'missing', 'expired', 'denied', 'limited', 'unavailable',
]);
export type CloudError = z.infer<typeof cloudError>;
