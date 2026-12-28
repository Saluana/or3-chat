// @vitest-environment node
import { EventEmitter } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { waitForFollowup } from '../muse-followup';
import { expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { museDelivery, pollMuse, setMuseDelivery, wakeMuse } from '../muse';
import type { Grant, InboxStore, IssuerRecord } from '../store';

vi.mock('../runtime', () => ({
    visitor: () => ({ host: 'test.example', address: 'fixture' }),
    limit: vi.fn(), audit: vi.fn(),
    availability: () => ({ store, muse: true, origin: 'https://test.example' }),
    authorize: () => ({ grant }),
}));
const grant = { id: 'id', binding: 'muse:one', status: 'active', expires: Date.now() + 600000 } as Grant;
let row: IssuerRecord | undefined;
let queued: string | undefined;
const store = {
    saveIssuer: (next: IssuerRecord) => { row = next; },
    removeIssuer: () => { row = undefined; },
    findIssuer: (_kind: string, key: string, byUid: boolean) => (byUid ? row?.uid : row?.id) === key ? row : undefined,
    queuedMuse: () => queued, museSignal: () => queued, renewMuse: vi.fn(),
} as unknown as InboxStore;
function request(channel: string) {
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), statusCode: 200 });
    const event = { node: { req: { url: '/api/mcp?muse-signal=' + channel }, res } } as unknown as H3Event;
    return { res, result: pollMuse(event) };
}

it('signals a queued message without fetching it and invalidates both open and old polls', async () => {
    await expect(setMuseDelivery(store, { ...grant, binding: 'dot' }, true)).rejects.toThrow('denied');
    await setMuseDelivery(store, grant, true);
    const channel = row!.uid!;
    const idle = request(channel);
    await vi.waitFor(async () => expect(await museDelivery(store, grant, 'https://test.example')).toMatchObject({ delivery: { ready: true } }));
    queued = 'private-request';
    wakeMuse(grant.id);
    const marker = await idle.result;
    expect(marker).toMatch(/^[a-f0-9]{64}$/);
    expect(await request(channel).result).toBe(marker);
    queued = 'another-request';
    expect(await request(channel).result).not.toBe(marker);
    queued = undefined;
    const pending = request(channel);
    await vi.waitFor(() => expect(pending.res.listenerCount('close')).toBe(1));
    await setMuseDelivery(store, grant, false);
    expect(await pending.result).toBe('');
    expect(pending.res.statusCode).toBe(410);
    await setMuseDelivery(store, grant, true);
    expect(row!.uid).not.toBe(channel);
    const old = request(channel);
    expect(await old.result).toBe('');
    expect(old.res.statusCode).toBe(410);
    expect(row!.expires).toBe(grant.expires);
    await setMuseDelivery(store, grant, false);
});

it('allows short pauses and recovers on a fresh poll without reading a turn', async () => {
    vi.useFakeTimers();
    const active = { ...grant, expires: Date.now() + 86_400_000 };
    const status = () => museDelivery(store, active, 'https://test.example');
    try {
        await setMuseDelivery(store, active, true);
        expect((await status()).lastContactAt).toBeUndefined();
        const channel = row!.uid!;
        queued = 'pending';
        await request(channel).result;
        const seen = Date.now();
        vi.setSystemTime(seen + 179_999);
        expect(await status()).toMatchObject({ lastContactAt: seen, delivery: { ready: true } });
        vi.setSystemTime(seen + 180_000);
        expect(await status()).toMatchObject({ lastContactAt: seen, delivery: { ready: false } });
        await request(channel).result;
        expect(await status()).toMatchObject({ lastContactAt: Date.now(), delivery: { ready: true } });
    } finally {
        queued = undefined;
        await setMuseDelivery(store, active, false);
        vi.useRealTimers();
    }
});

it('answers backup checks immediately without masking a stalled primary hook', async () => {
    vi.useFakeTimers();
    const active = { ...grant, expires: Date.now() + 86_400_000 };
    const status = () => museDelivery(store, active, 'https://test.example');
    try {
        await setMuseDelivery(store, active, true);
        const channel = row!.uid!;
        const backup = channel + '&backup=1';
        const malformed = request(channel + '&backup=2');
        await malformed.result;
        expect(malformed.res.statusCode).toBe(404);
        const idle = request(backup);
        expect(await idle.result).toBe('');
        expect(idle.res.statusCode).toBe(204);
        expect(await status()).toMatchObject({ delivery: { ready: false }, lastBackupAt: Date.now() });
        expect((await status()).lastContactAt).toBeUndefined();
        queued = 'test';
        const marker = await request(channel).result;
        const primary = Date.now();
        vi.advanceTimersByTime(3_600_000);
        expect(await request(backup).result).toBe(marker);
        expect(await status()).toMatchObject({ lastContactAt: primary, lastBackupAt: Date.now(), delivery: { ready: false } });
        await setMuseDelivery(store, active, false);
        const expired = request(backup);
        await expired.result;
        expect(expired.res.statusCode).toBe(410);
    } finally {
        queued = undefined;
        await setMuseDelivery(store, active, false);
        vi.useRealTimers();
    }
});

it('times out without sending data, releases waiters and limits concurrent checks', async () => {
    vi.useFakeTimers();
    try {
        await setMuseDelivery(store, grant, true);
        const channel = row!.uid!;
        const first = request(channel);
        const second = request(channel);
        const excess = request(channel);
        await vi.advanceTimersByTimeAsync(1);
        await excess.result;
        expect(excess.res.statusCode).toBe(429);
        const backup = request(channel + '&backup=1');
        const duplicate = request(channel + '&backup=1');
        await Promise.all([backup.result, duplicate.result]);
        expect(backup.res.statusCode).toBe(204);
        expect(duplicate.res.statusCode).toBe(429);
        expect(backup.res.listenerCount('close')).toBe(0);
        queued = 'pending';
        expect(await request(channel + '&backup=1').result).toMatch(/^[a-f0-9]{64}$/);
        queued = undefined;
        await vi.advanceTimersByTimeAsync(90000);
        for (const poll of [first, second]) {
            expect(await poll.result).toBe('');
            expect(poll.res.statusCode).toBe(204);
            expect(poll.res.listenerCount('close')).toBe(0);
        }
        expect(row!.expires).toBe(grant.expires);
    } finally {
        await setMuseDelivery(store, grant, false);
        vi.useRealTimers();
    }
});

it('does not extend primary readiness when a held request disconnects', async () => {
    vi.useFakeTimers();
    try {
        await setMuseDelivery(store, grant, true);
        const poll = request(row!.uid!);
        await vi.advanceTimersByTimeAsync(60_000);
        const before = (await museDelivery(store, grant, 'https://test.example')).lastContactAt;
        expect(before).toBeTruthy();
        vi.setSystemTime(Date.now() + 1000);
        poll.res.emit('close');
        expect(await poll.result).toBe('');
        expect((await museDelivery(store, grant, 'https://test.example')).lastContactAt).toBe(before);
        expect(poll.res.listenerCount('close')).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        await setMuseDelivery(store, grant, false);
        vi.useRealTimers();
    }
});

it('immediately releases a waiting primary when the direct handoff fails its recheck', async () => {
    vi.useFakeTimers();
    try {
        await setMuseDelivery(store, grant, true);
        const poll = request(row!.uid!);
        const res = new ServerResponse(new IncomingMessage(new Socket()));
        const access = Promise.withResolvers<{ grant: Grant; store: InboxStore }>();
        const read = vi.fn();
        const handoff = waitForFollowup(store, grant, res, () => access.promise, read);
        await vi.advanceTimersByTimeAsync(1);
        queued = 'pending';
        wakeMuse(grant.id);
        await vi.advanceTimersByTimeAsync(1);
        expect(poll.res.listenerCount('close')).toBe(1);
        access.reject(Error('denied'));
        await expect(handoff).rejects.toThrow('denied');
        await vi.advanceTimersByTimeAsync(1);
        expect(read).not.toHaveBeenCalled();
        expect(poll.res.listenerCount('close')).toBe(0);
        expect(await poll.result).toMatch(/^[a-f0-9]{64}$/);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        queued = undefined;
        await setMuseDelivery(store, grant, false);
        vi.useRealTimers();
    }
});

it('cannot recreate a hook disabled during an asynchronous heartbeat', async () => {
    await setMuseDelivery(store, grant, true);
    const channel = row!.uid!;
    store.compareIssuer = async expected => {
        expect(expected).toBe(row?.payload);
        await setMuseDelivery(store, grant, false);
        return false;
    };
    try {
        const poll = request(channel);
        expect(await poll.result).toBe('');
        expect(poll.res.statusCode).toBe(410);
        expect(row).toBeUndefined();
    } finally {
        delete store.compareIssuer;
    }
});
