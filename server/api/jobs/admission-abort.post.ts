/** Cancel a workspace-scoped admission before the client knows its job ID. */
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireJobWorkspaceAccess } from '../../utils/background-jobs/access';
import { getJobProvider } from '../../utils/background-jobs/store';
import { resolveSessionContext } from '../../auth/session';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { signalBackgroundStop } from '../../utils/background-jobs/lifecycle';
import { emitJobStatus } from '../../utils/background-jobs/viewers';
import { getScopedAdmissionKey, markAdmissionCancelled } from '../../utils/background-jobs/admission-cancels';
import { logBackgroundEvent } from '../../utils/background-jobs/logging';

export default defineEventHandler(async (event) => {
    setHeader(event, 'Cache-Control', 'no-store, private');
    requireCloudMutation(event);
    // Nobody is signed in yet, so only a small body may be held in memory.
    const body = await readLimitedJsonBody<{ admissionId?: unknown; workspaceId?: unknown } | null>(event)
        .catch((error: unknown) => {
            if ((error as { statusCode?: unknown }).statusCode === 413) throw error;
            return null;
        });
    const admissionId = typeof body?.admissionId === 'string' ? body.admissionId.trim() : '';
    const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId : '';
    if (!admissionId || admissionId.length > 128 || !workspaceId || workspaceId.length > 256) {
        setResponseStatus(event, 400);
        return { aborted: false, pending: false, error: 'Admission ID and workspace ID are required' };
    }

    const session = isSsrAuthEnabled(event) ? await resolveSessionContext(event) : null;
    const userId = session?.authenticated ? session.user?.id : undefined;
    if (!userId) {
        setResponseStatus(event, 401);
        return { aborted: false, pending: false, error: 'Authentication required' };
    }
    await requireJobWorkspaceAccess(event, session, workspaceId, 'workspace.write');

    // Scope is part of the provider's atomic key. A job that commits after this
    // check cannot change which user/workspace the cancellation can reach.
    const admissionKey = getScopedAdmissionKey(userId, workspaceId, admissionId);
    const provider = await getJobProvider();
    let result: { aborted: boolean; pending: boolean; jobId?: string };
    try {
        if (provider.cancelAdmission) {
            result = await provider.cancelAdmission(userId, admissionKey);
        } else {
            // Older adapters retain the documented single-instance fallback.
            logBackgroundEvent('warn', 'admission-abort-provider-without-durable-cancel');
            markAdmissionCancelled(admissionKey);
            const job = await provider.findJobByIdempotencyKey?.(admissionKey, userId);
            result = job
                ? { aborted: await provider.abortJob(job.id, userId), pending: false, jobId: job.id }
                : { aborted: false, pending: true };
        }
    } catch {
        // The provider may have persisted a marker before losing its response.
        // Neither success nor durable marker creation can be inferred here.
        logBackgroundEvent('error', 'background.admission.abort-error', { userId });
        setResponseStatus(event, 500);
        return { aborted: false, pending: false, state: 'abort_error' as const };
    }
    if (!result.aborted && !result.pending) {
        const job = result.jobId ? await provider.getJob(result.jobId, userId).catch(() => null) : null;
        if (!job || job.status === 'streaming') {
            setResponseStatus(event, 502);
            return { ...result, state: 'abort_rejected' as const };
        }
    }
    if (result.aborted && result.jobId) {
        signalBackgroundStop(result.jobId);
        const job = await provider.getJob(result.jobId, userId).catch(() => null);
        if (!job || job.status === 'streaming') {
            setResponseStatus(event, 202);
            return { ...result, aborted: false, pending: true, state: 'cancel_requested' as const };
        }
        if (job.status !== 'aborted') return { ...result, aborted: false, pending: false, state: 'already_terminal' as const };
        emitJobStatus(job.id, 'aborted', {
            content: job.content,
            contentLength: job.content.length,
            chunksReceived: job.chunksReceived,
            completedAt: job.completedAt,
        });
    }
    return { ...result, state: result.aborted ? 'aborted' as const : result.pending ? 'cancel_requested' as const : 'already_terminal' as const };
});
