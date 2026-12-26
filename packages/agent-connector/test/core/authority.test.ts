import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HostAuthority, JournalStore, remoteClosed } from '../../src/index.ts';
import { linkingCopy, removeUpgradeCopies } from '../../src/storage/upgrade-copies.ts';
import { fixture, linkDevice, owner, toggles } from './fixture.ts';

function track(authority: HostAuthority, deviceId: string) {
    const ended: string[] = [];
    const { hostGeneration } = authority.store.getHostState();
    authority.trackSession({ deviceId, generation: authority.store.linkedDevice(deviceId)!.generation, hostGeneration, close: (why) => ended.push(why) });
    return ended;
}

test('removing a device, stopping all, every switch and a pause end live connections at once', (t) => {
    const { store } = fixture(t);
    const authority = new HostAuthority(store);
    for (const [act, reason] of [
        [(id: string) => authority.removeDevice(id), 'removed'],
        [() => authority.stopAllRemoteAccess(), 'removed'],
        [() => void store.setToggles({ hostRemoteEnabled: false }), 'remote_off'],
        [() => void store.setToggles({ userEnabled: false }), 'remote_off'],
        [() => void store.setToggles({ instanceEnabled: false }), 'remote_off'],
        [() => store.setPaused(true), 'host_paused'],
        // Too short to be seen, but nothing from before it still counts.
        [() => { store.setPaused(true); store.setPaused(false); }, 'stopping'],
    ] as const) {
        store.setPaused(false);
        store.setToggles(toggles);
        const id = linkDevice(store);
        const ended = track(authority, id);
        authority.refreshSessions();
        assert.deepEqual(ended, []);
        act(id);
        authority.refreshSessions();
        assert.deepEqual(ended, [reason]);
    }
});

test('removal and stopping survive a restart and an older copy of the database', (t) => {
    const f = fixture(t);
    f.store.setToggles(toggles);
    const [first, second] = [linkDevice(f.store), linkDevice(f.store)];
    const path = f.store.databasePath;
    f.close();
    const old = readFileSync(path);
    new HostAuthority(f.reopen()).removeDevice(first);
    f.close();
    assert.deepEqual(f.reopen().linkedDevices().map((d) => d.deviceId), [second]);
    f.close();
    writeFileSync(path, old);
    assert.deepEqual(f.reopen().linkedDevices().map((d) => d.deviceId), [second]);
    new HostAuthority(f.reopen()).stopAllRemoteAccess();
    f.close();
    writeFileSync(path, old);
    const store = f.reopen();
    assert.equal(remoteClosed(store), 'remote_off');
    store.setToggles(toggles);
    assert.deepEqual(store.linkedDevices(), []);
    assert.equal(store.requireActiveBinding(owner, 'binding').hostGeneration, 1);
});

test('switching access off stays off with an older database, and leaves local work alone', (t) => {
    const f = fixture(t);
    f.store.setToggles(toggles);
    const waiting = f.approval();
    const path = f.store.databasePath;
    f.close();
    const old = readFileSync(path);
    f.reopen().setToggles({ hostRemoteEnabled: false });
    f.close();
    writeFileSync(path, old);
    const store = f.reopen();
    assert.equal(store.getHostState().hostRemoteEnabled, false);
    assert.equal(store.getApproval(owner, waiting.approvalId).status, 'pending');
});

test('older changes to a device are noticed too: wrong PINs, a block and its access', (t) => {
    const f = fixture(t);
    f.store.setToggles(toggles);
    const id = linkDevice(f.store);
    f.close();
    const old = readFileSync(f.store.databasePath);
    f.reopen().changeLinkedDevice(id, (device) => void device.wrongPins++);
    f.close();
    writeFileSync(f.store.databasePath, old);
    // It can't tell what changed, so the device has to be linked again.
    assert.equal(f.reopen().linkedDevice(id), undefined);
});

test('a one-time number counts once, also after a restart and with the clock set back', (t) => {
    const f = fixture(t);
    const id = linkDevice(f.store);
    f.store.useNonce(id, 'one', 5_000);
    assert.throws(() => f.store.useNonce(id, 'one', 5_000), /replayed_request/);
    assert.throws(() => f.reopen().useNonce(id, 'one', 5_000), /replayed_request/);
    const store = f.reopen();
    f.advance(10_000);
    store.useNonce(id, 'two', 20_000);
    f.advance(-10_000);
    assert.throws(() => store.useNonce(id, 'one', 5_000), /replayed_request/);
    store.useNonce(id, 'three', 5_001);
});

test('data from before linked devices is copied first, and its old devices are not trusted', (t) => {
    const f = fixture(t);
    const path = f.store.databasePath;
    const { dataDir } = f;
    f.close();
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE linked_nonces; DROP TABLE linked_devices; DROP TABLE host_keys; DROP TABLE terminal_question;
        CREATE TABLE trusted_devices (id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
        INSERT INTO trusted_devices VALUES('phone','key','sealed');`);
    db.close();
    const store = f.reopen();
    assert.deepEqual(store.linkedDevices(), []);
    assert.equal(store.listThreads(owner)[0]!.title, 'Private Thread');
    const copy = join(dataDir, 'journal.before-linked-devices.sqlite');
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    const before = new DatabaseSync(copy, { readOnly: true });
    assert.equal(before.prepare('SELECT id FROM trusted_devices').get()!.id, 'phone');
    assert.ok(before.prepare('SELECT count(*) AS n FROM agent_threads').get()!.n);
    before.close();
    f.close();
    f.reopen();
    assert.equal(readdirSync(dataDir).filter((name) => name.startsWith('journal.before')).length, 1);
});

test('deleting for good includes the copies from before an upgrade', (t) => {
    const f = fixture(t);
    const [inside, beside, other] = [join(f.dataDir, linkingCopy), f.dataDir + '.before-upgrade-1', f.dataDir + '-mine'];
    t.after(() => { for (const path of [beside, other]) rmSync(path, { recursive: true, force: true }); });
    writeFileSync(inside, 'old');
    for (const path of [beside, other]) mkdirSync(path);
    removeUpgradeCopies(f.dataDir, 60_000);
    assert.deepEqual([inside, beside, other].map((path) => existsSync(path)), [true, true, true]);
    removeUpgradeCopies(f.dataDir);
    assert.deepEqual([inside, beside, other].map((path) => existsSync(path)), [false, false, true]);
});

test('new data has nothing to copy, and its keys stay the same', (t) => {
    const f = fixture(t);
    assert.equal(existsSync(join(f.dataDir, 'journal.before-linked-devices.sqlite')), false);
    assert.equal(f.store.hostKey('noise', () => 'first'), 'first');
    assert.equal(new JournalStore({ dataDir: f.dataDir }).hostKey('noise', () => 'second'), 'first');
    assert.doesNotMatch(readFileSync(f.store.databasePath + '-wal', 'latin1'), /"?first"?/);
});
