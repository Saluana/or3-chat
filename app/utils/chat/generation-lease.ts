export const FOREGROUND_GENERATION_LEASE_MS = 30_000;

/** A rejected ownership check is terminal for this stream, even during cleanup. */
export class AssistantWriteConflict extends Error {
    constructor(readonly reason: 'missing' | 'deleted' | 'settled' | 'replaced') {
        super('The assistant write was not acknowledged: ' + reason);
        this.name = 'AssistantWriteConflict:' + reason;
    }
}

/** A retry replaced this saved reply. Nothing may write to it again, even its own late stream or job. */
export function isReplacedReply(data: Record<string, unknown> | null | undefined): boolean {
    return data?.generation_state === 'superseded' || typeof data?.superseded_by === 'string';
}

/** A server job can be retried under the same ID. An unnumbered attempt is never older. */
export function isOlderAttempt(attempt: unknown, than: unknown): boolean {
    return typeof attempt === 'number' && typeof than === 'number' && attempt < than;
}

export type ForegroundGenerationLease = {
    generation_lease_id: string;
    generation_heartbeat_at: number;
};

export function createForegroundGenerationLease(
    requestId: string,
    now = Date.now()
): ForegroundGenerationLease {
    return {
        generation_lease_id: requestId,
        generation_heartbeat_at: now,
    };
}

export function isStaleForegroundGeneration(
    message: {
        role?: string;
        pending?: boolean;
        data?: Record<string, unknown> | null;
    },
    now = Date.now()
): boolean {
    if (message.role !== 'assistant' || message.pending !== true) return false;
    if (typeof message.data?.background_job_id === 'string') return false;
    const heartbeat = message.data?.generation_heartbeat_at;
    return (
        typeof heartbeat !== 'number' ||
        !Number.isFinite(heartbeat) ||
        now - heartbeat >= FOREGROUND_GENERATION_LEASE_MS
    );
}

export function remainingForegroundLeaseMs(
    message: { data?: Record<string, unknown> | null },
    now = Date.now()
): number {
    const heartbeat = message.data?.generation_heartbeat_at;
    if (typeof heartbeat !== 'number' || !Number.isFinite(heartbeat)) return 0;
    return Math.max(0, FOREGROUND_GENERATION_LEASE_MS - (now - heartbeat));
}
