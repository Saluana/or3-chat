// @vitest-environment node
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { museDelivery, pollMuse, setMuseDelivery, wakeMuse } from '../muse';
import type { Grant, InboxStore, IssuerRecord } from '../store';

vi.mock('../runtime', () => ({
    visitor: () => ({ host: 'test.example', address: 'fixture' }),
    limit: vi.fn(),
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
    expect(() => setMuseDelivery(store, { ...grant, binding: 'dot' }, true)).toThrow('denied');
    setMuseDelivery(store, grant, true);
    const channel = row!.uid!;
    const idle = request(channel);
    await vi.waitFor(() => expect(museDelivery(store, grant, 'https://test.example')).toMatchObject({ delivery: { ready: true } }));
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
    setMuseDelivery(store, grant, false);
    expect(await pending.result).toBe('');
    expect(pending.res.statusCode).toBe(410);
    setMuseDelivery(store, grant, true);
    expect(row!.uid).not.toBe(channel);
    const old = request(channel);
    expect(await old.result).toBe('');
    expect(old.res.statusCode).toBe(410);
    expect(row!.expires).toBe(grant.expires);
    setMuseDelivery(store, grant, false);
});

it('allows short pauses and recovers on a fresh poll without reading a turn', async () => {
    vi.useFakeTimers();
    const active = { ...grant, expires: Date.now() + 86_400_000 };
    const status = () => museDelivery(store, active, 'https://test.example');
    try {
        setMuseDelivery(store, active, true);
        expect(status().lastContactAt).toBeUndefined();
        const channel = row!.uid!;
        queued = 'pending';
        await request(channel).result;
        const seen = Date.now();
        vi.setSystemTime(seen + 3_599_999);
        expect(status()).toMatchObject({ lastContactAt: seen, delivery: { ready: true } });
        vi.setSystemTime(seen + 3_600_000);
        expect(status()).toMatchObject({ lastContactAt: seen, delivery: { ready: false } });
        await request(channel).result;
        expect(status()).toMatchObject({ lastContactAt: Date.now(), delivery: { ready: true } });
    } finally {
        queued = undefined;
        setMuseDelivery(store, active, false);
        vi.useRealTimers();
    }
});

it('answers backup checks immediately without masking a stalled primary hook', async () => {
    vi.useFakeTimers();
    const active = { ...grant, expires: Date.now() + 86_400_000 };
    const status = () => museDelivery(store, active, 'https://test.example');
    try {
        setMuseDelivery(store, active, true);
        const channel = row!.uid!;
        const backup = channel + '&backup=1';
        const malformed = request(channel + '&backup=2');
        await malformed.result;
        expect(malformed.res.statusCode).toBe(404);
        const idle = request(backup);
        expect(await idle.result).toBe('');
        expect(idle.res.statusCode).toBe(204);
        expect(status()).toMatchObject({ delivery: { ready: false }, lastBackupAt: Date.now() });
        expect(status().lastContactAt).toBeUndefined();
        queued = 'test';
        const marker = await request(channel).result;
        const primary = Date.now();
        vi.advanceTimersByTime(3_600_000);
        expect(await request(backup).result).toBe(marker);
        expect(status()).toMatchObject({ lastContactAt: primary, lastBackupAt: Date.now(), delivery: { ready: false } });
        setMuseDelivery(store, active, false);
        const expired = request(backup);
        await expired.result;
        expect(expired.res.statusCode).toBe(410);
    } finally {
        queued = undefined;
        setMuseDelivery(store, active, false);
        vi.useRealTimers();
    }
});

it('times out without sending data, releases waiters and limits concurrent checks', async () => {
    vi.useFakeTimers();
    try {
        setMuseDelivery(store, grant, true);
        const channel = row!.uid!;
        const first = request(channel);
        const second = request(channel);
        const excess = request(channel);
        await vi.advanceTimersByTimeAsync(1);
        await excess.result;
        expect(excess.res.statusCode).toBe(429);
        await vi.advanceTimersByTimeAsync(90000);
        for (const poll of [first, second]) {
            expect(await poll.result).toBe('');
            expect(poll.res.statusCode).toBe(204);
            expect(poll.res.listenerCount('close')).toBe(0);
        }
        expect(row!.expires).toBe(grant.expires);
    } finally {
        setMuseDelivery(store, grant, false);
        vi.useRealTimers();
    }
});
