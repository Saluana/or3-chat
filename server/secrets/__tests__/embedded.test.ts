import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openEmbeddedSecretStore, type EmbeddedSecretStore } from '../embedded';
import type { ServerSecretStore } from '../registry';

const scope = { namespace: 'or3', ownerUserId: 'alice', workspaceId: 'former', consumerId: 'disabled' };
const name = 'api-key';
const value = 'synthetic credential 🦜';
const initial = { scope, name, value, expectedRevision: 0 };
const lookup = { scope, selector: { name } };
const bob = { ...scope, ownerUserId: 'bob' };

async function contract(store: ServerSecretStore) {
    await store.available();
    expect(await store.inspect({ scope, name })).toBeNull();
    await expect(store.delete({ scope, name, expectedRevision: 0 })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const first = await store.put(initial);
    expect(first).toMatchObject({ name, state: 'available', ref: { id: expect.stringMatching(/^[a-f0-9]{32}$/), revision: 1 } });
    expect(await store.inspect({ scope, name })).toEqual(first);
    expect(await store.resolve(lookup)).toEqual({ value, meta: first });
    expect(await store.resolve({ scope, selector: { ref: first.ref } })).toEqual({ value, meta: first });
    await expect(store.put(initial)).rejects.toMatchObject({ code: 'revision_conflict', status: 409 });
    const second = await store.put({ ...initial, value: 'replacement', expectedRevision: 1 });
    expect(second.ref).toEqual({ id: first.ref.id, revision: 2 });
    await expect(store.resolve({ scope, selector: { ref: first.ref } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.delete({ scope, name, expectedRevision: 1 })).rejects.toMatchObject({ code: 'revision_conflict' });
    const tombstone = await store.delete({ scope, name, expectedRevision: 2 });
    expect(tombstone).toMatchObject({ state: 'deleted', ref: { id: first.ref.id, revision: 3 } });
    await expect(store.resolve(lookup)).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.delete({ scope, name, expectedRevision: 3 })).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.put(initial)).rejects.toMatchObject({ code: 'revision_conflict' });
    const another = await store.put({ ...initial, name: 'another' });
    const page = await store.list({ scope, limit: 1 });
    expect(page.next).toBe(page.items[0]!.ref.id);
    const last = await store.list({ scope, after: page.next, limit: 1 });
    expect(last.next).toBeUndefined();
    expect([...page.items, ...last.items]).toEqual([another, tombstone].sort((a, b) => a.ref.id.localeCompare(b.ref.id)));
    const recreated = await store.put({ ...initial, expectedRevision: 3 });
    expect(recreated.ref).toEqual({ id: first.ref.id, revision: 4 });
    for (const other of [bob, { ...scope, workspaceId: 'other' }, { ...scope, consumerId: 'other' }]) {
        expect(await store.inspect({ scope: other, name })).toBeNull();
        await expect(store.resolve({ scope: other, selector: { ref: recreated.ref } })).rejects.toMatchObject({ code: 'not_found' });
        expect(await store.list({ scope: other })).toEqual({ items: [] });
    }
    await expect(store.inspect({ scope: { ...scope, namespace: 'foreign' }, name })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(store.put({ ...initial, value: 'a'.repeat(32 * 1024 + 1) })).rejects.toMatchObject({ code: 'too_large', status: 413 });
    await expect(store.inspect({ scope, name: 'a\0b' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.inspect({ scope, name }, { actorId: 'invalid\nactor' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.list({ scope, limit: 101 })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.resolve({ scope, selector: { name, ref: first.ref } })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.resolve({ scope, selector: { ref: { id: 'unknown', revision: 0 } } })).rejects.toMatchObject({ code: 'invalid_request' });
}

describe('embedded secret storage', () => {
    let base: string, path: string, key: string;
    let stores: EmbeddedSecretStore[];
    beforeEach(() => {
        base = mkdtempSync(join(tmpdir(), 'or3-embedded-'));
        path = join(base, 'private', 'secrets.sqlite');
        key = randomBytes(32).toString('hex');
        stores = [];
    });
    function open(initialize = false) {
        const store = openEmbeddedSecretStore({ path, key, namespace: scope.namespace, initialize });
        stores.push(store);
        return store;
    }
    function offline<T>(run: (db: DatabaseSync) => T) {
        const db = new DatabaseSync(path);
        try { return run(db); } finally { db.close(); }
    }
    afterEach(() => {
        for (const store of stores) store.close();
        rmSync(base, { recursive: true, force: true });
    });

    it('matches the scoped vault contract for reads, revisions, pagination, deletes and recreation', async () => {
        await contract(open(true));
    });

    it.runIf(process.env.OR3_TEST_EMBEDDED_VAULT_PARITY === 'true')('runs the same contract against a fresh local @or3/secrets vault', async () => {
        const { prepareSourceSecrets } = await import('../../../shared/dev/secrets');
        const { createClient } = await import('@or3/secrets/client');
        symlinkSync(join(process.cwd(), 'node_modules'), join(base, 'node_modules'));
        writeFileSync(join(base, 'package.json'), '{}');
        const owner = await prepareSourceSecrets(base, { PATH: process.env.PATH, HOME: base,
            SSR_AUTH_ENABLED: 'true', NODE_ENV: 'development' }, { mode: 'auto' });
        try {
            const client = createClient({ socketPath: owner.env.NUXT_SECRETS_SOCKET_PATH!,
                tokenFile: owner.env.NUXT_SECRETS_TOKEN_FILE!, vaultId: owner.env.NUXT_SECRETS_VAULT_ID!,
                serviceUid: Number(owner.env.NUXT_SECRETS_SERVICE_UID) });
            await contract({ ...client, available: async () => { await client.probe(); } });
        } finally { await owner.close(); }
    }, 45_000);

    it('preserves the database identity and value across restarts without persisting the value or key', async () => {
        const first = open(true);
        const result = await first.put(initial);
        const before = offline(db => db.prepare('SELECT ciphertext FROM secrets').get()!.ciphertext);
        const second = await first.put({ ...initial, expectedRevision: 1 });
        expect(result.ref.id).toBe(second.ref.id);
        expect(offline(db => db.prepare('SELECT ciphertext FROM secrets').get()!.ciphertext)).not.toBe(before);
        expect(JSON.stringify(await first.list({ scope }))).not.toContain(value);
        stores.pop()!.close();
        const bytes = readFileSync(path);
        expect(bytes.includes(value)).toBe(false);
        expect(bytes.includes(key)).toBe(false);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        const restarted = open();
        expect(restarted.databaseId).toMatch(/^[a-f0-9]{64}$/);
        expect(restarted.databaseId).toBe(first.databaseId);
        expect(await restarted.resolve(lookup)).toEqual({ value, meta: second });
    });

    it('allows only one winner for the same revision across independent connections', async () => {
        const a = open(true), b = open();
        const outcomes = await Promise.allSettled([a.put(initial), b.put({ ...initial, value: 'loser' })]);
        expect(outcomes).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'revision_conflict' } }]);
        expect((await b.resolve(lookup)).value).toBe(value);
        await b.put({ ...initial, expectedRevision: 1, value: 'new' });
        await expect(a.delete({ scope, name, expectedRevision: 1 })).rejects.toMatchObject({ code: 'revision_conflict' });
        expect((await a.resolve(lookup)).value).toBe('new');
    });

    it('fences account closure across every scope, even for stale writers and after reopening', async () => {
        const first = open(true), stale = open();
        const routine = { ...scope, workspaceId: 'another', consumerId: '@or3.mcp.routine' };
        await first.put(initial);
        await first.put({ ...initial, name: 'duplicate scope' });
        await first.put({ ...initial, scope: routine });
        await first.put({ ...initial, scope: bob });
        await first.put({ ...initial, scope: { ...scope, workspaceId: 'gone' } });
        await first.delete({ scope: { ...scope, workspaceId: 'gone' }, name, expectedRevision: 1 });
        expect(stale.ownerScopes('alice')).toEqual([
            { workspaceId: 'another', consumerId: routine.consumerId }, { workspaceId: 'former', consumerId: 'disabled' },
        ]);
        first.eraseOwner('alice');
        stale.eraseOwner('alice');
        expect(stale.ownerScopes('alice')).toEqual([]);
        expect(offline(db => db.prepare('SELECT COUNT(*) AS n FROM secrets WHERE owner=?').get('alice')!.n)).toBe(0);
        await expect(stale.put(initial)).rejects.toMatchObject({ code: 'forbidden' });
        await expect(stale.resolve(lookup)).rejects.toMatchObject({ code: 'forbidden' });
        await expect(open().put({ ...initial, scope: routine })).rejects.toMatchObject({ code: 'forbidden' });
        expect((await first.resolve({ ...lookup, scope: bob })).value).toBe(value);
    });

    it.each([bob, { ...scope, workspaceId: 'elsewhere' }, { ...scope, consumerId: 'other' }])(
        'rejects ciphertext copied into a different scope (%j)', async other => {
            const store = open(true);
            await store.put(initial);
            const target = await store.put({ ...initial, scope: other, value: 'target value' });
            offline(db => db.prepare(`UPDATE secrets SET (ciphertext,mac)=
                (SELECT ciphertext,mac FROM secrets WHERE id<>?) WHERE id=?`).run(target.ref.id, target.ref.id));
            await expect(store.resolve({ ...lookup, scope: other })).rejects.toMatchObject({ code: 'integrity_failure' });
            await expect(store.inspect({ scope: other, name })).rejects.toMatchObject({ status: 503 });
            await expect(store.put({ ...initial, scope: other, expectedRevision: 1 })).rejects.toMatchObject({ status: 503 });
        });

    it('rolls back both the closure fence and erasure if the commit is blocked', async () => {
        const store = open(true);
        await store.put(initial);
        offline(reader => {
            reader.exec('BEGIN; SELECT * FROM secrets');
            try { expect(() => store.eraseOwner('alice')).toThrow('unavailable'); }
            finally { reader.exec('ROLLBACK'); }
        });
        expect((await store.resolve(lookup)).value).toBe(value);
        store.eraseOwner('alice');
        await expect(store.put(initial)).rejects.toMatchObject({ code: 'forbidden' });
    }, 10_000);

    it('rejects a changed scope even if the complete sealed record and revision are preserved', async () => {
        const store = open(true);
        await store.put(initial);
        offline(db => db.exec("UPDATE secrets SET owner='bob'"));
        expect(() => store.ownerScopes('bob')).toThrow('integrity_failure');
        await expect(store.resolve({ ...lookup, scope: bob })).rejects.toMatchObject({ status: 503 });
    });

    it('refuses initialization over orphaned journal state', () => {
        path = join(base, 'missing.sqlite');
        writeFileSync(path + '-journal', 'orphan', { mode: 0o600 });
        expect(() => open(true)).toThrow();
        expect(existsSync(path)).toBe(false);
        expect(readFileSync(path + '-journal', 'utf8')).toBe('orphan');
    });

    it('refuses missing, empty and foreign databases without overwriting any of them', () => {
        expect(() => open()).toThrow();
        expect(existsSync(path)).toBe(false);
        path = join(base, 'existing.sqlite');
        writeFileSync(path, '', { mode: 0o600 });
        expect(() => open(true)).toThrow();
        expect(statSync(path).size).toBe(0);
        offline(db => db.exec('CREATE TABLE existing (data TEXT)'));
        const before = readFileSync(path);
        expect(() => open(true)).toThrow();
        expect(readFileSync(path)).toEqual(before);
    });

    it('rejects a missing or wrong key and never regenerates a missing or corrupt canary', async () => {
        const store = open(true);
        await store.put(initial);
        const bytes = readFileSync(path);
        for (const wrong of ['', 'xxx', 'b'.repeat(64)]) {
            expect(() => openEmbeddedSecretStore({ path, key: wrong, namespace: 'or3', initialize: true })).toThrow();
        }
        expect(() => openEmbeddedSecretStore({ path, key, namespace: 'other', initialize: true })).toThrow();
        expect(readFileSync(path)).toEqual(bytes);
        offline(db => db.exec("UPDATE authority SET canary='invalid'"));
        await expect(store.available()).rejects.toMatchObject({ status: 503 });
        await expect(store.resolve(lookup)).rejects.toMatchObject({ status: 503 });
        expect(() => open(true)).toThrow();
        offline(db => db.exec('DELETE FROM authority'));
        expect(() => open(true)).toThrow();
        expect(offline(db => db.prepare('SELECT count(*) AS n FROM authority').get()!.n)).toBe(0);
    });

    it('rejects public permissions, linked files, changed file identity and unrecognized schema', async () => {
        const store = open(true);
        const old = path + '.previous';
        chmodSync(path, 0o644);
        expect(() => open()).toThrow();
        chmodSync(path, 0o600);
        chmodSync(dirname(path), 0o755);
        await expect(store.available()).rejects.toMatchObject({ status: 503 });
        expect(() => open()).toThrow();
        chmodSync(dirname(path), 0o700);
        symlinkSync(path, path + '-journal');
        expect(() => open()).toThrow();
        rmSync(path + '-journal');
        linkSync(path, old);
        expect(() => open()).toThrow();
        rmSync(old);
        offline(db => db.exec('CREATE TABLE unexpected (x)'));
        await expect(store.available()).rejects.toMatchObject({ status: 503 });
        expect(() => open(true)).toThrow();
        renameSync(path, old);
        symlinkSync(old, path);
        expect(() => open(true)).toThrow();
        await expect(store.available()).rejects.toMatchObject({ status: 503 });
    });
});
