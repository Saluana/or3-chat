import type { ApprovalRequest } from './index.ts';

/**
 * A reply written before a decision may still be asking for permission. `now` is for the computer that decides
 * when a request has expired. Everyone else is told.
 */
export function decisionPreview(requests: ApprovalRequest[], requestId: string | undefined, timestamp: number, now = 0) {
    if (!requestId) return;
    const latest = requests.filter(a => a.requestId === requestId && !a.detached)
        .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))[0];
    if (!latest) return;
    const status = latest.status === 'pending' && latest.expiresAt <= now ? 'expired' : latest.status;
    if (status === 'pending' || (latest.resolvedAt ?? latest.expiresAt) < timestamp) return;
    return {
        allowed_once: 'Permission granted',
        denied: latest.kind === 'question' ? 'Question declined' : 'Permission denied',
        expired: 'Request expired',
        cancelled: 'Request closed',
        answered: 'Question answered',
    }[status];
}
