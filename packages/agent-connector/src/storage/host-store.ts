import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    fsyncSync,
    openSync,
    existsSync,
    lstatSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { Envelope, LocalKeyStore, prepareDirectory, type KeyStore } from './encryption.ts';
import { schema, connectorSchema } from './schema.ts';
import { linkingCopy } from './upgrade-copies.ts';
import type { SendingKey, UnlockMinutes } from '../../../agent-link/src/contract/index.ts';
import {
    isIdentifier,
    type AgentEvent,
    type ExperimentalToggleState,
} from '../contracts/index.ts';

export interface StoreOptions {
    dataDir: string;
    hostName?: string;
    keyStore?: KeyStore;
    now?: () => number;
}
interface Identity {
    hostName: string;
    publicKeyPem: string;
    privateKeyPem: string;
}
interface Fence {
    remoteGeneration?: number;
    /** Access from other devices was switched off. */
    remoteOff?: boolean;
    generation: number;
    /** From the first pairing experiment. Kept so an older connector can still read this file. */
    revoked: Record<string, number>;
    /** The newest revision of each linked device, including removed ones. */
    revisions?: Record<string, number>;
}
const MAX_LINKED_DEVICES = 32;

export type UnlockMethod =
    | { kind: 'pin'; salt: string; hash: string }
    /** macOS asks. Only for the workspace window on this same computer. */
    | { kind: 'mac' }
    | { kind: 'passkey'; id: string; publicKey: string; counter: number; transports?: string[] };
export interface LinkedDeviceRecord {
    deviceId: string;
    name: string;
    /** Opens the secure channel. */
    readingKey: string;
    /** Signs sends and approvals. */
    sendingKey: SendingKey;
    /** The one address its passkeys work on. */
    origin: string;
    /** The OR3 server the Mac app used when it was linked. It counts only while the app uses that one. */
    server?: string;
    agentIds: string[];
    /** Every agent connected here, also ones added later. `agentIds` counts again once somebody chooses. */
    allAgents?: true;
    approvals: boolean;
    lockReading: boolean;
    unlockMinutes?: UnlockMinutes;
    linkedAt: number;
    lastUsedAt?: number;
    /** Goes up when access changes, so a signature made before no longer counts. */
    generation: number;
    method?: UnlockMethod;
    /** In a row. Saved before each PIN is checked. At `PIN_TRIES` the device is blocked. */
    wrongPins: number;
    /** Newest one-time number that was forgotten. */
    numbersOver?: number;
    revision: number;
    remoteGeneration: number;
}
export interface TerminalQuestion {
    id: string;
    title: string;
    message: string;
    /** The person has to type these digits, as the other device shows them. */
    code?: string;
    expiresAt: number;
}
export type HostState = ExperimentalToggleState & {
    remoteGeneration: number;
    hostId: string;
    hostName: string;
    hostPublicKeyPem: string;
    paused: boolean;
};
export function requireCondition(ok: unknown, code = 'access_denied'): asserts ok {
    if (!ok) throw Error(code);
}

/** Synchronous writes use a single SQLite write lock across connector and offline CLI processes. */
export abstract class HostStore {
    protected db: DatabaseSync;
    protected envelope: Envelope;
    readonly now: () => number;
    readonly databasePath: string;
    #fencePath: string;
    #events: AgentEvent[] | undefined;
    #listeners = new Set<(event: AgentEvent) => void>();
    #identity: Identity;
    #foreground?: DatabaseSync;

    constructor(options: StoreOptions | string) {
        const {
            dataDir,
            hostName = hostname(),
            keyStore,
            now = Date.now,
        } = typeof options === 'string' ? { dataDir: options } : options;
        this.now = now;
        prepareDirectory(dataDir);
        this.databasePath = join(dataDir, 'journal.sqlite');
        this.#fencePath = join(dataDir, 'authority.fence');
        for (const path of [
            this.databasePath,
            join(dataDir, 'foreground.lock'),
            this.#fencePath,
            this.databasePath + '-wal',
            this.databasePath + '-shm',
        ]) {
            const stat = lstatSync(path, { throwIfNoEntry: false });
            requireCondition(!stat || (stat.isFile() && stat.nlink === 1), 'unsafe_data_file');
        }
        if (!keyStore && existsSync(this.#fencePath))
            requireCondition(existsSync(join(dataDir, 'owner.key')), 'missing_owner_key');
        this.envelope = new Envelope(keyStore ?? new LocalKeyStore(dataDir));
        this.db = new DatabaseSync(this.databasePath);
        let creatingFence = false as boolean;
        try {
            this.backUpBeforeLinking(dataDir);
            this.db.exec(schema + connectorSchema);
            this.#identity = this.transaction(() => {
                // Additive upgrades for existing preview databases, under the same writer lock.
                if (!this.get("SELECT 1 FROM pragma_table_info('host_meta') WHERE name='remote_generation'"))
                    this.run('ALTER TABLE host_meta ADD COLUMN remote_generation INTEGER NOT NULL DEFAULT 1');
                if (
                    !this.get("SELECT 1 FROM pragma_table_info('agent_threads') WHERE name='pending_summary_text'")
                )
                    this.run('ALTER TABLE agent_threads ADD COLUMN pending_summary_text TEXT');
                const meta = this.get('SELECT * FROM host_meta');
                if (!meta) {
                    requireCondition(!existsSync(this.#fencePath), 'missing_host_identity');
                    const hostId = randomUUID();
                    const keys = generateKeyPairSync('ed25519', {
                        publicKeyEncoding: { format: 'pem', type: 'spki' },
                        privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
                    });
                    const identity = { hostName, publicKeyPem: keys.publicKey, privateKeyPem: keys.privateKey };
                    this.run(
                        'INSERT INTO host_meta(id,host_id,identity) VALUES (1,?,?)',
                        hostId,
                        this.envelope.encrypt(identity, 'identity', hostId),
                    );
                    // Set first: writing can still fail after the fence is in place.
                    creatingFence = true;
                    this.writeFence({ generation: 1, revoked: {} });
                    return identity;
                }
                return this.envelope.decrypt<Identity>(meta.identity, 'identity', String(meta.host_id));
            });
        } catch (e) {
            // The fence is in place before the identity commits. Without one it would refuse every later start.
            try {
                // Rollback released the writer lock. Hold it again so another start cannot publish a new fence
                // between checking for a committed identity and removing the failed start's file.
                if (creatingFence) this.transaction(() => {
                    if (!this.get('SELECT 1 FROM host_meta')) rmSync(this.#fencePath, { force: true });
                });
            } catch {
                /* The identity may have been saved, so the fence stays. */
            }
            this.db.close();
            this.envelope.clear();
            throw e;
        }
    }
    /** Data from before linked devices gets a full copy next to it first. It goes after a week, see `removeUpgradeCopies`. */
    private backUpBeforeLinking(dataDir: string) {
        const has = (name: string) => this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);
        this.db.exec('PRAGMA busy_timeout=5000');
        if (!has('host_meta') || has('linked_devices')) return;
        const copy = join(dataDir, linkingCopy);
        const temporary = copy + '.' + randomUUID();
        this.db.prepare('VACUUM INTO ?').run(temporary);
        chmodSync(temporary, 0o600);
        renameSync(temporary, copy);
    }
    /** Claim before crash recovery, never from a status or offline control command. */
    claimForeground() {
        requireCondition(!this.#foreground, 'already_running');
        // A separate SQLite file gives us an OS-released exclusive lock across
        // crashes, PID reuse and hosts where process inspection is unavailable.
        const lock = new DatabaseSync(join(dirname(this.databasePath), 'foreground.lock'));
        try {
            lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
            this.run('INSERT OR REPLACE INTO foreground(id,pid) VALUES (1,?)', process.pid);
            this.#foreground = lock;
        } catch (error) {
            lock.close();
            if ((error as { errcode?: number }).errcode === 5) throw Error('already_running');
            throw error;
        }
    }
    releaseForeground() {
        if (!this.#foreground) return;
        try {
            this.run('DELETE FROM foreground WHERE pid=?', process.pid);
        } finally {
            this.#foreground.close();
            this.#foreground = undefined;
        }
    }
    close() {
        this.releaseForeground();
        this.#listeners.clear();
        this.db.close();
        this.envelope.clear();
    }
    protected get(sql: string, ...params: SQLInputValue[]) {
        return this.db.prepare(sql).get(...params);
    }
    protected all(sql: string, ...params: SQLInputValue[]) {
        return this.db.prepare(sql).all(...params);
    }
    protected run(sql: string, ...params: SQLInputValue[]) {
        return this.db.prepare(sql).run(...params);
    }
    transaction<T>(work: () => T): T {
        if (this.#events) return work();
        this.db.exec('BEGIN IMMEDIATE');
        const events: AgentEvent[] = (this.#events = []);
        let result: T;
        try {
            result = work();
            requireCondition(!(result instanceof Promise), 'async_transaction');
            this.db.exec('COMMIT');
        } catch (error) {
            // SQLite rolls back by itself when the disk is full.
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            throw error;
        } finally {
            this.#events = undefined;
        }
        for (const event of events)
            for (const listener of this.#listeners) {
                try {
                    listener(event);
                } catch {
                    /* A disconnected subscriber cannot undo a committed operation. */
                }
            }
        return result;
    }
    protected queueEvent(event: AgentEvent) {
        this.#events!.push(event);
    }
    subscribe(listener: (event: AgentEvent) => void) {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
    // Keep browser enrollment separate from the journal, tab credentials and remote devices.
    sealBrowserLink(publicKey: string, expiresAt: number, ...scope: string[]) {
        return this.envelope.encrypt({ publicKey, expiresAt }, 'browser-link', this.getHostState().hostId, ...scope);
    }
    browserLink(cookie: string, ...scope: string[]) {
        try {
            const link = this.envelope.decrypt<{ publicKey: string; expiresAt: number }>(
                cookie, 'browser-link', this.getHostState().hostId, ...scope,
            );
            if (link.expiresAt > this.now()) return link;
        } catch {
            // Legacy cookies and cookies belonging to another connector cannot resume.
        }
    }

    getHostState(): HostState {
        const row = this.get('SELECT * FROM host_meta')!;
        return {
            hostId: String(row.host_id),
            hostName: this.#identity.hostName,
            hostPublicKeyPem: this.#identity.publicKeyPem,
            hostGeneration: Number(row.authorization_generation),
            remoteGeneration: Number(row.remote_generation),
            paused: row.paused !== 0,
            hostRemoteEnabled: row.remote_enabled === 1,
            instanceEnabled: row.instance_enabled === 1,
            userEnabled: row.user_enabled === 1,
        };
    }

    // This separate host-local high water mark survives restoring an older SQLite file.
    // It cannot protect against an attacker rolling back the entire host and its keys.
    private readFence(): Fence {
        const hostId = String(this.get('SELECT host_id FROM host_meta')!.host_id);
        return this.envelope.decrypt<Fence>(readFileSync(this.#fencePath, 'utf8'), 'fence', hostId);
    }
    private writeFence(fence: Fence) {
        const hostId = String(this.get('SELECT host_id FROM host_meta')!.host_id);
        const tmp = this.#fencePath + '.' + randomUUID();
        try {
            writeFileSync(tmp, this.envelope.encrypt(fence, 'fence', hostId), {
                mode: 0o600,
                flag: 'wx',
                flush: true,
            });
            renameSync(tmp, this.#fencePath);
        } catch (error) {
            try {
                rmSync(tmp, { force: true });
            } catch {
                /* The failed write is what matters. */
            }
            throw error;
        }
        if (process.platform !== 'win32') {
            const fd = openSync(dirname(this.#fencePath), 'r');
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
        }
    }
    protected assertFreshAuthority(generation: number) {
        requireCondition(this.readFence().generation === generation, 'stale_authority');
    }
    protected abstract fenceWork(): void;
    protected reconcileFence() {
        this.transaction(() => {
            const fence = this.readFence();
            const { hostGeneration: current, remoteGeneration } = this.getHostState();
            const remoteFloor = fence.remoteGeneration ?? 1;
            requireCondition(fence.generation >= current && remoteFloor >= remoteGeneration, 'invalid_fence');
            if (remoteFloor > remoteGeneration)
                this.run('UPDATE host_meta SET remote_enabled=0, remote_generation=?', remoteFloor);
            if (fence.remoteOff) this.run('UPDATE host_meta SET remote_enabled=0');
            if (fence.generation > current) {
                this.run('UPDATE host_meta SET remote_enabled=0, authorization_generation=?', fence.generation);
                this.fenceWork();
            }
        });
    }
    // Rotate remote grants without interrupting local prompts, approvals or processes.
    stopAllRemoteAccess() {
        return this.transaction(() => {
            const fence = this.readFence();
            const host = this.getHostState();
            requireCondition(
                fence.generation === host.hostGeneration &&
                    (fence.remoteGeneration ?? 1) === host.remoteGeneration,
                'stale_authority',
            );
            fence.remoteGeneration = host.remoteGeneration + 1;
            fence.remoteOff = true;
            this.writeFence(fence);
            this.run('UPDATE host_meta SET remote_enabled=0, remote_generation=?', fence.remoteGeneration);
            return this.getHostState();
        });
    }
    private bumpHostGeneration() {
        return this.transaction(() => {
            const fence = this.readFence();
            const previous = this.getHostState().hostGeneration;
            requireCondition(fence.generation === previous, 'stale_authority');

            fence.generation++;
            this.writeFence(fence);
            this.run('UPDATE host_meta SET authorization_generation=?', fence.generation);
            this.fenceWork();
            return fence.generation;
        });
    }
    setToggles(patch: Partial<Omit<ExperimentalToggleState, 'hostGeneration'>>) {
        return this.transaction(() => {
            const host = this.getHostState();
            let disable = false;
            const wasRemote = host.hostRemoteEnabled;
            for (const key of ['hostRemoteEnabled', 'instanceEnabled', 'userEnabled'] as const) {
                if (!Object.hasOwn(patch, key)) continue;
                requireCondition(typeof patch[key] === 'boolean', 'invalid_toggle');
                // Closing this computer to other devices leaves the work on it alone.
                if (host[key] && !patch[key] && key !== 'hostRemoteEnabled') disable = true;
                host[key] = patch[key];
            }
            if (host.hostRemoteEnabled !== wasRemote)
                this.writeFence({ ...this.readFence(), remoteOff: !host.hostRemoteEnabled });
            this.run(
                'UPDATE host_meta SET remote_enabled=?,instance_enabled=?,user_enabled=?',
                +host.hostRemoteEnabled,
                +host.instanceEnabled,
                +host.userEnabled,
            );
            if (disable) this.bumpHostGeneration();
            return this.getHostState();
        });
    }
    setPaused(paused: boolean) {
        this.transaction(() => {
            if (this.getHostState().paused === paused) return;
            this.run('UPDATE host_meta SET paused=?', +paused);
            if (paused) this.bumpHostGeneration();
        });
    }

    /** A private value kept with the owner's other sealed records. Made once, then always the same. */
    hostKey(name: 'noise' | 'iroh', make: () => string): string {
        return this.transaction(() => {
            const row = this.get('SELECT payload FROM host_keys WHERE name=?', name);
            if (row) return this.envelope.decrypt<string>(row.payload, 'host-key', name);
            const value = make();
            this.run('INSERT INTO host_keys VALUES(?,?)', name, this.envelope.encrypt(value, 'host-key', name));
            return value;
        });
    }

    // Linked devices. Every change that matters raises the device's `revision` here and in the fence, so a
    // database restored from before that change is noticed and the device has to be linked again.
    linkedDevices(): LinkedDeviceRecord[] {
        const { revisions = {}, remoteGeneration = 1 } = this.readFence();
        return this.all('SELECT id,payload FROM linked_devices').flatMap((row) => {
            const id = String(row.id);
            const device = this.envelope.decrypt<LinkedDeviceRecord>(row.payload, 'linked-device', id);
            const known = Object.hasOwn(revisions, id) && device.revision >= revisions[id]!;
            return known && device.deviceId === id && device.remoteGeneration === remoteGeneration ? [device] : [];
        });
    }
    linkedDevice(deviceId: string) {
        return this.linkedDevices().find((device) => device.deviceId === deviceId);
    }
    addLinkedDevice(device: Omit<LinkedDeviceRecord, 'revision' | 'remoteGeneration'>) {
        const { deviceId } = device;
        this.transaction(() => {
            requireCondition(isIdentifier(deviceId) && device.agentIds.every(isIdentifier));
            // Rows from before a stop-all are over for good.
            const live = this.linkedDevices();
            for (const { id } of this.all('SELECT id FROM linked_devices'))
                if (!live.some((item) => item.deviceId === id)) this.deleteLinkedDevice(String(id));
            requireCondition(live.length < MAX_LINKED_DEVICES, 'too_many_devices');
            requireCondition(!live.some((item) => item.readingKey === device.readingKey), 'duplicate_device');
            this.run('INSERT INTO linked_devices VALUES(?,?)', deviceId, '');
            this.saveLinkedDevice({ ...device, revision: 1, remoteGeneration: this.getHostState().remoteGeneration });
        });
        this.fenceDevice(deviceId, 1);
    }
    /** Runs `change` on the newest record under the write lock. It throws to leave everything as it was. */
    changeLinkedDevice(deviceId: string, change: (device: LinkedDeviceRecord) => void) {
        const device = this.transaction(() => {
            const current = this.linkedDevice(deviceId);
            requireCondition(current, 'device_unavailable');
            change(current);
            current.revision++;
            this.saveLinkedDevice(current);
            return current;
        });
        this.fenceDevice(deviceId, device.revision);
        return device;
    }
    touchLinkedDevice(deviceId: string) {
        this.transaction(() => {
            const device = this.linkedDevice(deviceId);
            if (device) this.saveLinkedDevice({ ...device, lastUsedAt: this.now() });
        });
    }
    removeLinkedDevice(deviceId: string) {
        const next = this.transaction(() => {
            const device = this.linkedDevice(deviceId);
            requireCondition(device, 'device_unavailable');
            this.deleteLinkedDevice(deviceId);
            return device.revision + 1;
        });
        this.fenceDevice(deviceId, next);
    }
    /**
     * Refuses a number seen before. Numbers are forgotten once their time is over, and from then on
     * anything as old as they were is refused too, even if the clock is set back.
     */
    useNonce(deviceId: string, nonce: string, expiresAt: number) {
        this.transaction(() => {
            const device = this.linkedDevice(deviceId);
            requireCondition(device, 'device_unavailable');
            const over = Number(this.get(
                'SELECT max(expires_at) AS latest FROM linked_nonces WHERE device_id=? AND expires_at<?', deviceId, this.now(),
            )?.latest ?? 0);
            if (over > (device.numbersOver ?? 0)) {
                device.numbersOver = over;
                this.saveLinkedDevice(device);
                this.run('DELETE FROM linked_nonces WHERE device_id=? AND expires_at<=?', deviceId, over);
            }
            requireCondition(expiresAt > (device.numbersOver ?? 0) &&
                this.run('INSERT OR IGNORE INTO linked_nonces VALUES(?,?,?)', deviceId, nonce, expiresAt).changes === 1,
            'replayed_request');
        });
    }
    private saveLinkedDevice(device: LinkedDeviceRecord) {
        this.run('UPDATE linked_devices SET payload=? WHERE id=?',
            this.envelope.encrypt(device, 'linked-device', device.deviceId), device.deviceId);
    }
    private deleteLinkedDevice(deviceId: string) {
        this.run('DELETE FROM linked_nonces WHERE device_id=?', deviceId);
        this.run('DELETE FROM linked_devices WHERE id=?', deviceId);
    }
    /** After the commit, so a crash in between leaves the device working and the change kept. */
    private fenceDevice(deviceId: string, revision: number) {
        this.transaction(() => {
            const fence = this.readFence();
            fence.revisions = { ...fence.revisions, [deviceId]: Math.max(revision, fence.revisions?.[deviceId] ?? 0) };
            this.writeFence(fence);
        });
    }

    // One question at a time for a person at this computer's terminal, when no Mac app can show a dialog.
    askInTerminal(question: TerminalQuestion) {
        this.run('INSERT OR REPLACE INTO terminal_question VALUES(1,?,NULL)',
            this.envelope.encrypt(question, 'terminal-question'));
    }
    terminalQuestion(): (TerminalQuestion & { answer?: boolean }) | undefined {
        const row = this.get('SELECT payload,answer FROM terminal_question');
        if (!row) return;
        const question = this.envelope.decrypt<TerminalQuestion>(row.payload, 'terminal-question');
        if (question.expiresAt <= this.now()) return;
        return row.answer === null ? question : { ...question, answer: row.answer === 1 };
    }
    /** False when that question is gone or already answered. */
    answerInTerminal(id: string, allow: boolean) {
        return this.transaction(() => {
            const open = this.terminalQuestion();
            if (open?.id !== id || open.answer !== undefined) return false;
            this.run('UPDATE terminal_question SET answer=?', +allow);
            return true;
        });
    }
    endTerminalQuestion(id: string) {
        this.transaction(() => {
            const row = this.get('SELECT payload FROM terminal_question');
            if (row && this.envelope.decrypt<TerminalQuestion>(row.payload, 'terminal-question').id === id)
                this.run('DELETE FROM terminal_question');
        });
    }
}
