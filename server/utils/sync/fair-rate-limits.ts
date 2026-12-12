import type { RateLimitResult } from '../rate-limit/types';

export type FairSyncOperation = 'pull' | 'cursor';
const WINDOW_MS = 60_000;
const QUOTAS = {
    pull: { account: 180, installation: 45, legacy: 120 },
    cursor: { account: 72, installation: 20, legacy: 60 },
} as const;

interface AccountWindow {
    total: number[];
    installations: Map<string, number[]>;
    lastAccepted: number;
}
type FairDecision = RateLimitResult & { limit: number };

export function createFairSyncLimiter(
    now = () => performance.now(),
    maxAccounts = 10_000,
    maxInstallations = 8,
) {
    const accounts: Record<FairSyncOperation, Map<string, AccountWindow>> = {
        pull: new Map(),
        cursor: new Map(),
    };
    const expire = (times: number[], before: number) => {
        while (times.length && times[0]! <= before) times.shift();
    };
    return (account: string, operation: FairSyncOperation, hint: string | undefined): FairDecision => {
        const quota = QUOTAS[operation];
        const installation = hint && /^[0-9a-f]{8}$/.test(hint) ? hint : '';
        const laneLimit = installation ? quota.installation : quota.legacy;
        const current = now();
        const before = current - WINDOW_MS;
        const windows = accounts[operation];
        let entry = windows.get(account);
        const denied = (timestamp: number) => ({
            allowed: false,
            remaining: 0,
            retryAfterMs: Math.max(1, timestamp + WINDOW_MS - current),
            limit: quota.account,
        });
        if (!entry) {
            if (windows.size >= maxAccounts) {
                // Map order is last accepted request. Do not evict active caps.
                for (const [key, window] of windows) {
                    if (window.lastAccepted > before) break;
                    windows.delete(key);
                }
                if (windows.size >= maxAccounts) return denied(windows.values().next().value!.lastAccepted);
            }
            entry = { total: [], installations: new Map(), lastAccepted: current };
        }
        expire(entry.total, before);
        if (entry.total.length >= quota.account) return denied(entry.total[0]!);

        let active = 0;
        let earliestSlot = Infinity;
        for (const [key, times] of entry.installations) {
            expire(times, before);
            if (!times.length) entry.installations.delete(key);
            else if (key) {
                active++;
                earliestSlot = Math.min(earliestSlot, times.at(-1)!);
            }
        }
        const existing = entry.installations.get(installation);
        if (installation && !existing && active >= maxInstallations) return denied(earliestSlot);
        const lane = existing ?? [];
        if (lane.length >= laneLimit) return denied(lane[0]!);

        lane.push(current);
        entry.total.push(current);
        entry.installations.set(installation, lane);
        entry.lastAccepted = current;
        windows.delete(account);
        windows.set(account, entry);
        return {
            allowed: true,
            limit: quota.account,
            remaining: Math.min(quota.account - entry.total.length, laneLimit - lane.length),
        };
    };
}

/** The hint is never authorization. Even new installation IDs count against one account ceiling. */
export const consumeFairSyncRequest = createFairSyncLimiter();
