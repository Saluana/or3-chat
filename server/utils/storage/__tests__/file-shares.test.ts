import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimShare, currentShare, issueShare, pruneFileShares } from '../file-shares';

const source = { owner: 'author', workspace: 'main', hash: 'sha256:example' };
const original = Buffer.from('never store this cleartext');
const issue = () => issueShare(source, 'private.txt', original);
const allow = vi.fn(async () => {});
let location: string;
beforeEach(() => {
    location = mkdtempSync(join(tmpdir(), 'or3-share-'));
    vi.stubEnv('OR3_ADMIN_DATA_DIR', location);
    allow.mockClear();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(location, { recursive: true, force: true });
});

it('stores neither the key nor the clear file and claims once under contention', async () => {
    const share = issue();
    expect(currentShare(source)).toEqual({ id: share.id, expires: share.expires });
    const disk = readFileSync(join(location, 'file-shares', 'links.sqlite'));
    for (const value of [share.token, original.toString(), original.toString('base64'), 'private.txt'])
        expect(disk.includes(value)).toBe(false);
    expect(() => issue()).toThrow();
    const results = await Promise.all([claimShare(share.token, allow), claimShare(share.token, allow)]);
    expect(results.filter(Boolean)).toEqual([{ name: 'private.txt', bytes: original }]);
    expect(allow).toHaveBeenCalledWith(source);
    expect(currentShare(source)).toBeNull();
});

it('scopes revocation and cannot consume a replacement after an authorization delay', async () => {
    const first = issue();
    for (const other of [{ owner: 'other' }, { workspace: 'other' }, { hash: 'other' }])
        expect(currentShare({ ...source, ...other }, first.id)).toBeNull();
    expect(currentShare(source)?.id).toBe(first.id);
    const pending = claimShare(first.token, allow);
    expect(currentShare(source, first.id)).toBeNull();
    const next = issue();
    expect(await pending).toBeUndefined();
    expect(currentShare(source, first.id)?.id).toBe(next.id);
    expect(await claimShare(next.token, allow)).toBeTruthy();
});

it('refuses a lost membership, an invalid key and a link expiring during authorization', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const link = issue();
    expect(link.expires).toBe(started + 86_400_000);
    expect(await claimShare('wrong', allow)).toBeUndefined();
    expect(allow).not.toHaveBeenCalled();
    await expect(claimShare(link.token, async () => { throw Error('removed'); })).rejects.toThrow('removed');
    expect(await claimShare(link.token, async () => { vi.setSystemTime(link.expires); })).toBeUndefined();
    expect(currentShare(source)).toBeNull();
    pruneFileShares();
    vi.setSystemTime(started);
    expect(currentShare(source)).toBeNull();
});
