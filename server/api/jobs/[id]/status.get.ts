/**
 * @module server/api/jobs/[id]/status.get
 *
 * Purpose:
 * Polls the current state and content of a background job.
 */
import { createHash } from 'node:crypto';
import { canReusePollTools } from '~~/shared/chat/poll-tools';
import { getJobLiveState, readViewerSnapshot } from '../../../utils/background-jobs/viewers';
import { requireJobWorkspaceAccess } from '../../../utils/background-jobs/access';
import { getJobProvider } from '../../../utils/background-jobs/store';
import { resolveSessionContext } from '../../../auth/session';
import { isSsrAuthEnabled } from '../../../utils/auth/is-ssr-auth-enabled';
import { shouldResetBackgroundContent } from '../../../utils/background-jobs/recovery';
import { projectJobViewWithChildStatus } from '../../../utils/background-jobs/job-view';

/**
 * GET /api/jobs/:id/status
 *
 * Purpose:
 * Retrieve job progress suitable for polling clients.
 *
 * Behavior:
 * - Checks auth/ownership.
 * - Supports `offset` parameter to retrieve only new content (delta).
 *
 * Use Case:
 * - Client reconnection.
 * - Legacy polling fallback if SSE fails.
 */
export default defineEventHandler(async (event) => {
    const jobId = getRouterParam(event, 'id');

    if (!jobId) {

        setResponseStatus(event, 400);
        return { error: 'Missing job ID' };
    }

    // Job content is user-specific and changes frequently; intermediaries must
    // not reuse a stale response after a reconnect or workspace switch.
    setHeader(event, 'Cache-Control', 'no-store, private');

    // Resolve user ID for authorization
    let userId: string | null = null;
    let session: Awaited<ReturnType<typeof resolveSessionContext>> | null = null;
    if (isSsrAuthEnabled(event)) {
        session = await resolveSessionContext(event);
        if (session.authenticated && session.user?.id) {
            userId = session.user.id;
        }
    }

    if (!userId) {

        setResponseStatus(event, 401);
        return { error: 'Authentication required' };
    }

    const provider = await getJobProvider();
    const job = await readViewerSnapshot(provider, jobId, userId);

    if (!job) {

        setResponseStatus(event, 404);
        return { error: 'Job not found or unauthorized' };
    }

    await requireJobWorkspaceAccess(event, session, job.execution?.workspaceId, 'workspace.read');

    const query = getQuery(event);
    const offsetParam = typeof query.offset === 'string' ? query.offset : null;
    const offset = offsetParam ? Number(offsetParam) : null;
    const reasoningOffsetParam =
        typeof query.reasoning_offset === 'string'
            ? query.reasoning_offset
            : null;
    const reasoningOffset = reasoningOffsetParam
        ? Number(reasoningOffsetParam)
        : null;
    const attemptParam =
        typeof query.attempt === 'string' ? Number(query.attempt) : null;
    const view = await projectJobViewWithChildStatus(provider, job, userId, getJobLiveState(jobId));
    // Child history lookups can outlive the original membership check.
    if (view.tool_calls?.some(call => call.delegation?.version === 3)) {
        await requireJobWorkspaceAccess(event, session, job.execution?.workspaceId, 'workspace.read');
    }
    const { attempt: currentAttempt, content: effectiveContent,
        reasoning_text: effectiveReasoning } = view;
    const attemptChanged = shouldResetBackgroundContent(
        attemptParam, currentAttempt, offset
    );

    if (
        typeof offset === 'number' &&
        Number.isFinite(offset) &&
        offset >= 0 &&
        typeof effectiveContent === 'string'
    ) {
        const contentLength = effectiveContent.length;
        // A committed terminal snapshot is immutable. For tracked polls return
        // the same authorized view as a full read. A live-only result can still
        // be superseded, so keep its refetch and all attempt resets intact.
        if (query.ft === '1' && query.attempt === String(currentAttempt) &&
            job.status !== 'streaming' && job.status === view.status && job.attempts === currentAttempt &&
            Number.isFinite(job.completedAt) &&
            job.content === effectiveContent && job.reasoning === effectiveReasoning && offset <= contentLength) {
            return { ...view, reasoning_length: effectiveReasoning.length };
        }
        const safeOffset = attemptChanged ? 0 : Math.min(offset, contentLength);
        const contentDelta = attemptChanged
            ? undefined
            : effectiveContent.slice(safeOffset);

        const reasoningLength = effectiveReasoning.length;
        const safeReasoningOffset = attemptChanged
            ? 0
            : reasoningOffset !== null &&
                Number.isFinite(reasoningOffset) &&
                reasoningOffset >= 0
              ? Math.min(reasoningOffset, reasoningLength)
              : reasoningLength;
        const reasoningDelta = attemptChanged
            ? undefined
            : reasoningOffset !== null &&
                Number.isFinite(reasoningOffset) &&
                reasoningOffset >= 0
              ? effectiveReasoning.slice(safeReasoningOffset)
              : effectiveReasoning;
        // Hash only material results, after all viewer projection and access checks.
        // The digest covers the entire visible array, including same-length edits.
        const requested = query.tv;
        let toolValidator: string | undefined;
        if (view.tool_calls?.length && view.status === 'streaming' && query.attempt === String(currentAttempt) &&
            Number.isSafeInteger(offset) && offset <= contentLength &&
            reasoningOffset !== null && Number.isSafeInteger(reasoningOffset) &&
            reasoningOffset >= 0 && reasoningOffset <= reasoningLength &&
            typeof requested === 'string' && (requested === '1' || /^[a-f0-9]{64}$/.test(requested)) &&
            canReusePollTools(view.tool_calls)) {
            // Avoid JSON-escaping large results on each poll. The header records
            // each string's length in UTF-16 units, so boundaries are unambiguous.
            // UTF-16LE also preserves lone surrogates that UTF-8 would replace.
            const header = view.tool_calls.map(call => typeof call.result === 'string'
                ? { ...call, result: [call.result.length] } : call);
            const hash = createHash('sha256').update(JSON.stringify([jobId, currentAttempt, header]));
            for (const call of view.tool_calls) {
                if (typeof call.result === 'string') hash.update(call.result, 'utf16le');
            }
            toolValidator = hash.digest('hex');
        }
        const unchanged = toolValidator !== undefined && requested === toolValidator;
        return {
            ...view,
            ...(unchanged ? { tool_calls: undefined, tools_unchanged: toolValidator }
                : toolValidator ? { tool_validator: toolValidator } : {}),
            content_delta: contentDelta,
            content_length: contentLength,
            content_reset: attemptChanged || undefined,
            content:
                attemptChanged || safeOffset < offset
                    ? effectiveContent
                    : undefined,
            reasoning_delta: reasoningDelta,
            reasoning_length: reasoningLength,
            reasoning_text:
                attemptChanged ||
                reasoningOffset === null ||
                !Number.isFinite(reasoningOffset) ||
                safeReasoningOffset < reasoningOffset
                    ? effectiveReasoning
                    : undefined,
            reasoning_reset: attemptChanged || undefined,
        };
    }

    return {
        ...view,
        reasoning_length: effectiveReasoning.length,
    };
});
