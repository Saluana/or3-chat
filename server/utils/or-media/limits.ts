import { createError, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { getRateLimitProvider } from '../rate-limit/store';
import { checkAndRecordLlmRequest } from '../llm/rate-limiter';
import { MAX_IMAGES_PER_REPLY } from '~~/shared/or-media/operations';

export async function chargeMediaRequest(event: H3Event, user: string, kind: 'image' | 'video', receipt: boolean) {
    const config = useRuntimeConfig(event);
    const limits = config.limits;
    const rateKey = user ? 'user:' + user : 'ip:' + event.node.req.socket.remoteAddress;
    const store = getRateLimitProvider();
    const bucket = receipt ? 'media-poll:' : 'media-submit:' + kind + ':';
    const allowed = await store.checkAndRecord(bucket + rateKey,
        { windowMs: 60_000, maxRequests: receipt ? 60 : kind === 'image' ? MAX_IMAGES_PER_REPLY : 4 });
    if (!allowed.allowed) throw createError({ statusCode: 429 });
    if (!receipt && limits.enabled !== false) {
        if (limits.requestsPerMinute > 0 && !checkAndRecordLlmRequest(rateKey,
            { windowMs: 60_000, maxRequests: limits.requestsPerMinute }).allowed) throw createError({ statusCode: 429 });
        if (limits.maxMessagesPerDay > 0 && !(await store.checkAndRecord('daily:' + rateKey,
            { windowMs: 86400000, maxRequests: limits.maxMessagesPerDay })).allowed) throw createError({ statusCode: 429 });
    }
}
