import { backgroundClientToolDigest } from '~~/shared/chat/background-client-tool-claim';
import { backgroundJobClientToolIdentity } from '../../../../utils/background-jobs/client-tool-identity';
import { randomUUID } from 'node:crypto';
import { getChatJobExecution } from '../../../../utils/background-jobs/types';
import { createError, defineEventHandler, setHeader } from 'h3';
import { requireSession } from '../../../../auth/can';
import { requireJobWorkspaceAccess } from '../../../../utils/background-jobs/access';
import { resolveSessionContext } from '../../../../auth/session';
import { getJobProvider } from '../../../../utils/background-jobs/store';
import { readLimitedJsonBody } from '../../../../utils/security/limited-json-body';
import { requireSameOriginMutation } from '../../../../utils/security/mutation-guard';
import {
    checkSyncRateLimit,
    recordSyncRequest,
} from '../../../../utils/sync/rate-limiter';
import { enforceRateLimit } from '../../../../utils/rate-limit/enforce';
import { DELEGATE_CHAT_CLAIM_MS, DELEGATE_CHAT_TOOL } from '~~/shared/chat/delegation';

const CLAIM_TTL_MS = 30_000;

export default defineEventHandler(async (event) => {
    setHeader(event, 'Cache-Control', 'no-store, private');
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-tool-intent',
        intentValue: 'claim',
        requireJson: true,
    });
    const session = await resolveSessionContext(event);
    requireSession(session);
    const userId = session.user?.id;
    if (!userId) throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    const jobId = getRouterParam(event, 'id');
    const body = await readLimitedJsonBody<{
        callId?: unknown;
        deviceId?: unknown;
    }>(event, 4 * 1024);
    const callId = typeof body.callId === 'string' ? body.callId : '';
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
    if (
        !jobId ||
        !callId ||
        callId.length > 256 ||
        !deviceId ||
        deviceId.length > 256
    ) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid tool claim' });
    }

    // Reserve the request after validation but before provider work so
    // concurrent calls cannot share one slot and invalid requests are free.
    enforceRateLimit(event, checkSyncRateLimit(userId, 'chat-tool:claim'));
    recordSyncRequest(userId, 'chat-tool:claim');
    const provider = await getJobProvider();
    if (!provider.claimClientToolCall) {
        throw createError({ statusCode: 501, statusMessage: 'Client tool bridge unavailable' });
    }
    const current = await provider.getJob(jobId, userId);
    const execution = current ? getChatJobExecution(current) : undefined;
    const workspaceId = execution?.workspaceId;
    if (!current || !workspaceId) {
        throw createError({ statusCode: 404, statusMessage: 'Job not found' });
    }
    if (execution.body._clientDeviceId !== deviceId) {
        throw createError({
            statusCode: 409,
            statusMessage: 'Tool call belongs to another browser device',
            data: { code: 'device_mismatch' },
        });
    }
    await requireJobWorkspaceAccess(event, session, workspaceId, 'workspace.write');

    const identity = backgroundJobClientToolIdentity(current);
    if (!identity || identity.call.id !== callId) throw createError({ statusCode: 409, statusMessage: 'Tool call no longer pending' });
    const claimDigest = backgroundClientToolDigest(identity);
    const claimToken = `or3ct1.${claimDigest}.${randomUUID()}`;
    const claimExpiresAt = Date.now() + (identity.call.name === DELEGATE_CHAT_TOOL ? DELEGATE_CHAT_CLAIM_MS : CLAIM_TTL_MS);
    const claimed = await provider.claimClientToolCall(
        jobId,
        userId,
        callId,
        claimToken,
        claimExpiresAt
    );
    const pending = claimed ? getChatJobExecution(claimed)?.clientToolCall : undefined;
    const claimedIdentity = claimed ? backgroundJobClientToolIdentity(claimed) : null;
    if (!claimed || !pending || pending.callId !== callId || !claimedIdentity ||
        pending.claimToken !== claimToken || backgroundClientToolDigest(claimedIdentity) !== claimDigest) {
        throw createError({ statusCode: 409, statusMessage: 'Tool call already claimed' });
    }
    const admittedBody = getChatJobExecution(claimed)?.body;
    const reasoning = admittedBody?.reasoning && typeof admittedBody.reasoning === 'object'
        ? admittedBody.reasoning as { effort?: unknown } : undefined;
    return {
        claimToken,
        claimExpiresAt,
        claimDigest,
        call: {
            id: pending.callId,
            name: pending.name,
            arguments: pending.arguments,
            argumentFingerprint: pending.argumentFingerprint,
            definition: pending.definition,
        },
        context: {
            workspaceId,
            threadId: claimed.threadId,
            messageId: claimed.messageId,
        },
        ...(pending.name === DELEGATE_CHAT_TOOL && typeof admittedBody?.model === 'string' ? {
            parentModel: { model: admittedBody.model, thinking: Boolean(reasoning && reasoning.effort !== 'none'),
                reasoningEffort: typeof reasoning?.effort === 'string' ? reasoning.effort : null },
        } : {}),
    };
});
