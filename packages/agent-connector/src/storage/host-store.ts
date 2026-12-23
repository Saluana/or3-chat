import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import {
    closeSync,
    fsyncSync,
    openSync,
    existsSync,
    lstatSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { Envelope, LocalKeyStore, prepareDirectory, type KeyStore } from './encryption.ts';
import { schema, connectorSchema } from './schema.ts';
import {
    isTrustedDevice,
    isDeviceScope,
    isIdentifier,
    type AgentEvent,
    type TrustedDevice,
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
    generation: number;
    revoked: Record<string, number>;
    enrollmentFloor?: number;
    deviceGenerations?: Record<string, number>;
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
        try {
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
                    this.writeFence({ generation: 1, revoked: {} });
                    return identity;
                }
                return this.envelope.decrypt<Identity>(meta.identity, 'identity', String(meta.host_id));
            });
        } catch (e) {
            this.db.close();
            this.envelope.clear();
            throw e;
        }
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
            this.db.exec('ROLLBACK');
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
        writeFileSync(tmp, this.envelope.encrypt(fence, 'fence', hostId), {
            mode: 0o600,
            flag: 'wx',
            flush: true,
        });
        renameSync(tmp, this.#fencePath);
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
            for (const [fingerprint, time] of Object.entries(fence.revoked)) {
                this.run('INSERT OR IGNORE INTO revoked_keys VALUES (?,?)', fingerprint, time);
            }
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
            for (const key of ['hostRemoteEnabled', 'instanceEnabled', 'userEnabled'] as const) {
                if (!Object.hasOwn(patch, key)) continue;
                requireCondition(typeof patch[key] === 'boolean', 'invalid_toggle');
                if (host[key] && !patch[key]) disable = true;
                host[key] = patch[key];
            }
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
    isRevoked(fingerprint: string) {
        const fence = this.readFence();
        return (
            fence.generation !== this.getHostState().hostGeneration ||
            Object.hasOwn(fence.revoked, fingerprint) ||
            !!this.get('SELECT 1 FROM revoked_keys WHERE fingerprint=?', fingerprint)
        );
    }
    listDevices() {
        const fence = this.readFence();
        return this.all('SELECT id,payload FROM trusted_devices').map((row) => {
            const device = this.envelope.decrypt<TrustedDevice & { authorizationGeneration?: number }>(
                row.payload,
                'device',
                String(row.id),
            );
            // Legacy grants cannot safely inherit authority from a later generation.
            device.enrolledHostGeneration ??= device.authorizationGeneration ?? 0;
            device.deviceGeneration ??= 1;
            const legacyStale =
                device.authorizationGeneration !== undefined &&
                device.authorizationGeneration !== fence.generation;
            delete device.authorizationGeneration;
            requireCondition(isTrustedDevice(device) && device.deviceId === row.id);
            const revoked = this.get(
                'SELECT revoked_at FROM revoked_keys WHERE fingerprint=?',
                device.keyFingerprint,
            );
            if (revoked) device.revokedAt = Number(revoked.revoked_at);
            if (
                legacyStale ||
                (device.enrolledRemoteGeneration ?? 1) !== (fence.remoteGeneration ?? 1) ||
                device.enrolledHostGeneration < (fence.enrollmentFloor ?? 1) ||
                device.deviceGeneration < (fence.deviceGenerations?.[device.deviceId] ?? 1)
            )
                device.revokedAt ??= 0;
            return device;
        });
    }
    enrollDevice(device: TrustedDevice) {
        requireCondition(
            isTrustedDevice(device) &&
                device.deviceGeneration === 1 &&
                !this.isRevoked(device.keyFingerprint) &&
                device.enrolledHostGeneration === this.getHostState().hostGeneration &&
                (device.enrolledRemoteGeneration ?? 1) === this.getHostState().remoteGeneration,
        );
        const prior = this.listDevices().find((d) => d.keyFingerprint === device.keyFingerprint);
        if (prior) {
            requireCondition(prior.revokedAt !== undefined);
            this.run('DELETE FROM request_nonces WHERE device_id=?', prior.deviceId);
            this.run('DELETE FROM trusted_devices WHERE id=?', prior.deviceId);
        }
        this.run(
            'INSERT INTO trusted_devices VALUES(?,?,?)',
            device.deviceId,
            device.keyFingerprint,
            this.envelope.encrypt(device, 'device', device.deviceId),
        );
    }
    requireDevice(deviceId: string, bindingId: string, permission: keyof TrustedDevice['scope']) {
        const host = this.getHostState();
        const device = this.listDevices().find((d) => d.deviceId === deviceId);
        requireCondition(
            host.hostRemoteEnabled &&
                host.instanceEnabled &&
                host.userEnabled &&
                !host.paused &&
                device &&
                device.revokedAt === undefined &&
                !this.isRevoked(device.keyFingerprint) &&
                device.scope[permission] === true &&
                device.agentIds.includes(bindingId),
        );
        return device;
    }
    consumeNonce(device: TrustedDevice, nonce: string, expiresAt: number) {
        this.run('DELETE FROM request_nonces WHERE expires_at<?', this.now());
        requireCondition(
            this.run('INSERT OR IGNORE INTO request_nonces VALUES(?,?,?)', device.deviceId, nonce, expiresAt)
                .changes === 1,
            'replayed_request',
        );
        device.lastUsedAt = this.now();
        this.run(
            'UPDATE trusted_devices SET payload=? WHERE id=?',
            this.envelope.encrypt(device, 'device', device.deviceId),
            device.deviceId,
        );
    }
    updateDeviceScope(deviceId: string, scope: TrustedDevice['scope'], agentIds: string[]) {
        requireCondition(isDeviceScope(scope) && Array.isArray(agentIds) && agentIds.every(isIdentifier));
        return this.changeDevice(deviceId, { scope, agentIds });
    }
    removeDevice(deviceId: string) {
        this.changeDevice(deviceId);
    }
    private changeDevice(deviceId: string, change?: Pick<TrustedDevice, 'scope' | 'agentIds'>) {
        return this.transaction(() => {
            const device = this.listDevices().find((d) => d.deviceId === deviceId);
            requireCondition(device && device.revokedAt === undefined);
            const fence = this.readFence();
            requireCondition(fence.generation === this.getHostState().hostGeneration, 'stale_authority');
            if (change) Object.assign(device, change);
            else {
                device.revokedAt = this.now();
                fence.revoked[device.keyFingerprint] = device.revokedAt;
                this.run('INSERT INTO revoked_keys VALUES(?,?)', device.keyFingerprint, device.revokedAt);
            }
            (fence.deviceGenerations ??= {})[deviceId] = ++device.deviceGeneration;
            this.writeFence(fence);
            this.run(
                'UPDATE trusted_devices SET payload=? WHERE id=?',
                this.envelope.encrypt(device, 'device', deviceId),
                deviceId,
            );
            return device;
        });
    }
}
