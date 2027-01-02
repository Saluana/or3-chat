import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';

// Only the packaged Mac listener creates a permit. The header is never supplied by
// the remote peer. It lives from dispatch to the first loopback request, at most.
export type Check = (event: H3Event) => Promise<void | { ok: true }>;
const pending = new Map<string, { method: string; path: string; check: Check }>();

export function issuePermit(method: string, path: string, check: Check) {
    const key = randomUUID();
    pending.set(key, { method, path, check });
    return { key, revoke: () => pending.delete(key) };
}
export function takePermit(key: string, method: string, path: string) {
    const item = pending.get(key);
    pending.delete(key);
    if (item?.method === method && item.path === path) return item.check;
}
