/** Loaded only by the managed Mac child. Agent grants, routes and cookies never enter this host. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
    MessagePipe, RemoteAccessAction, RemoteAccessStatus, RunningHost,
} from '../../../agent-link/src/contract/index.ts';
import {
    REMOTE_API, remoteSlug, validRemoteName, workspaceSite, type ApprovalRequest, type EnrollmentResult, type HostLease, type RenewRequest,
} from '../../../agent-link/src/contract/hosted.ts';
import { createIrohHostProvider } from '../../../agent-link/src/providers/iroh/host.ts';
import { relayAddress } from '../../../agent-link/src/providers/iroh/route.ts';
import type { StaticKey } from '../../../agent-link/src/secure/noise.ts';
import { Envelope, JournalStore } from '../storage/index.ts';
import { channelKey, networkKey } from './host-keys.ts';
import { WorkspaceLinks } from './workspace-links.ts';
import { WorkspaceGateway } from './workspace-gateway.ts';
import { DeviceLock } from './device-lock.ts';

function validBindingOrigin(origin: string, directory: string) {
    try {
        const url = new URL(origin);
        return url.origin === origin && url.protocol === 'https:' && !url.port &&
            !!remoteSlug(url.hostname, workspaceSite(directory));
    } catch { return false; }
}

type Binding = { origin: string; credential: string; revision: number };
type RegistrationMode = 'invite_only' | 'disabled' | 'open';
interface Preferences {
    installationId: string;
    directory: string;
    /** Independent of the cloud revision. Unchanged by switching modes or reconnecting. */
    revision: number;
    sharingGeneration: number;
    keepAwake: boolean;
    binding?: Binding;
    sharedSince?: number;
    registrationMode?: RegistrationMode;
}

export interface HostOptions {
    directory: string;
    dataDir: string;
    key: Uint8Array;
    restored: boolean;
    startHost?: typeof startIroh;
    configureRemoteAdmin(info: {
        origin: string; inviteOrigin(): Promise<string>; sharedSince: number; mode: RegistrationMode; saveMode(mode: RegistrationMode): Promise<void>;
    } | null): void;
    serve(pipe: MessagePipe, access: {
        origin: string; workspaceOrigin: string; role: 'owner' | 'member'; revision: number; sharingGeneration: number;
        sharedSince?: number; signal: AbortSignal; authenticated(): void; deviceId: string; activity?(): void;
    }): Promise<void>;
}

const LEASE_MS = 300_000;
const RENEW_MS = 120_000;
class Refused extends Error {}
const failure = 'Couldn’t finish turning off remote access. Check the free space on your Mac and try again.';

async function startIroh(secretKey: Uint8Array, admit: (id: string) => Promise<string>) {
    const { SecretKey } = await import('@number0/iroh');
    const relayUrl = await admit(SecretKey.fromBytes(secretKey).public().toString());
    return createIrohHostProvider({ workspace: true, secretKey, relayUrl }).start();
}

export class WorkspaceHost {
    readonly #options: HostOptions;
    readonly #store: JournalStore;
    readonly #lock: DeviceLock;
    readonly #file: string;
    readonly #envelope: Envelope;
    readonly #state: Preferences;
    #running?: RunningHost;
    #links?: WorkspaceLinks;
    #gateway?: WorkspaceGateway;
    #lease?: HostLease;
    #status: RemoteAccessStatus['state'] = 'off';
    #problem?: string;
    #timer?: NodeJS.Timeout;
    #expiry?: NodeJS.Timeout;
    #epoch = 0;
    #closed = false;
    #key?: StaticKey;
    #pending?: Promise<void>;

    constructor(options: HostOptions) {
        this.#options = options;
        const { dataDir, directory, key } = options;
        if (!workspaceSite(directory) || key.length !== 32) throw Error('Invalid settings');
        const keyStore = { getKey: () => key };
        this.#store = new JournalStore({ dataDir, keyStore, hostName: 'Your Mac' });
        this.#lock = new DeviceLock(this.#store, () => {});
        this.#envelope = new Envelope(keyStore);
        this.#file = join(dataDir, 'workspace');
        const existing = lstatSync(this.#file, { throwIfNoEntry: false });
        if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size > 16_384)) throw Error('Invalid settings');
        this.#state = existing ? this.#envelope.decrypt<Preferences>(readFileSync(this.#file, 'utf8'), 'workspace') :
            { installationId: randomUUID(), directory, revision: Date.now(), sharingGeneration: 0, keepAwake: false };
        const sameDirectory = this.#state.directory === directory;
        this.#state.directory = directory;
        const binding = this.#state.binding;
        if (options.restored || !sameDirectory || (binding && !validBindingOrigin(binding.origin, directory))) {
            this.disable(sameDirectory);
            if (this.#status === 'unavailable') {
                this.close();
                throw Error('Could not revoke previous workspace');
            }
        } else if (!binding) this.forgetDevices();
        if (this.#state.binding) this.connect(false);
    }

    private save() {
        const temp = this.#file + '.' + randomUUID();
        try {
            writeFileSync(temp, this.#envelope.encrypt(this.#state, 'workspace'), { mode: 0o600, flag: 'wx', flush: true });
            renameSync(temp, this.#file);
        } catch (error) {
            try { rmSync(temp, { force: true }); } catch { /* Never load a partial file. */ }
            throw error;
        }
    }
    private saveRestriction() {
        // Never restore an older, more permissive mode if the disk filled.
        try { this.save(); }
        catch (error) {
            this.disable();
            throw error;
        }
    }
    private async post<T>(action: 'start' | 'exchange' | 'admit' | 'validate' | 'renew' | 'disconnect', body: unknown, token?: string) {
        const response = await fetch(this.#options.directory + REMOTE_API + '/' + action, {
            method: 'POST', body: JSON.stringify(body), credentials: 'omit', redirect: 'error',
            headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
            signal: AbortSignal.timeout(10_000),
        });
        // A missing directory route during a rollout says nothing about the
        // stored pairing. Retry within the existing lease, then pause access.
        if (response.status === 404 && (action === 'renew' || action === 'admit')) throw Error('Unavailable');
        if ([401, 402, 403, 404, 409, 410].includes(response.status)) throw new Refused();
        if (!response.ok) throw Error('Unavailable');
        return await response.json() as T;
    }
    private current(epoch: number) {
        return !this.#closed && epoch === this.#epoch;
    }
    private active() {
        return !this.#closed && !!this.#lease && this.#lease.expiresAt > Date.now();
    }
    private async key() {
        return this.#key ??= await channelKey(this.#store);
    }
    private async enroll() {
        if (this.#state.binding || this.#status === 'authorizing') return;
        const epoch = ++this.#epoch;
        this.#problem = undefined;
        this.#status = 'authorizing';
        const verifier = randomBytes(32).toString('base64url');
        try {
            const { requestId, authorizeUrl, expiresAt } = await this.post<ApprovalRequest>('start', {
                installationId: this.#state.installationId,
                hostKey: Buffer.from((await this.key()).publicKey).toString('base64url'),
                verifierHash: createHash('sha256').update(verifier).digest('base64url'),
            });
            if (!this.current(epoch)) return;
            if (!/^[\w-]{43}$/.test(requestId) || authorizeUrl !== this.#options.directory + '/remote-access/authorize#request=' + requestId ||
                !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('Invalid approval');
            const until = Math.min(Date.now() + LEASE_MS, expiresAt);
            const check = async () => {
                if (!this.current(epoch)) return;
                try {
                    if (until <= Date.now()) throw new Refused();
                    const result = await this.post<EnrollmentResult>('exchange', { requestId, verifier });
                    if (!this.current(epoch)) return;
                    if (!result.pending) {
                        const { origin, credential, revision } = result;
                        if (!validBindingOrigin(origin, this.#options.directory) || !/^[\w-]{43}$/.test(credential) ||
                            !Number.isSafeInteger(revision)) throw new Refused();
                        this.#state.binding = { origin, revision, credential };
                        this.#state.sharedSince = undefined;
                        this.save();
                        this.connect(true);
                        return;
                    }
                } catch (error) {
                    if (!this.current(epoch)) return;
                    if (error instanceof Refused || this.#state.binding) {
                        this.disable();
                        this.#problem = 'Approval ended. Enable remote access to try again.';
                        return;
                    }
                }
                this.#timer = setTimeout(check, 3000);
            };
            this.#timer = setTimeout(check, 3000);
            return authorizeUrl;
        } catch {
            if (this.current(epoch)) {
                this.#status = 'off';
                this.#problem = 'Couldn’t reach OR3. Try again when you’re online.';
            }
        }
    }
    private connect(pair: boolean) {
        this.#status = 'connecting';
        const epoch = ++this.#epoch;
        void this.ensureHost(epoch, pair).catch(error => this.failed(epoch, error));
    }
    private async ensureHost(epoch: number, pair: boolean) {
        const binding = this.#state.binding!;
        const key = await this.key();
        if (!this.current(epoch)) return;
        const running = await (this.#options.startHost ?? startIroh)(networkKey(this.#store), async id => {
            if (!this.current(epoch)) throw new Refused();
            const { relayUrl } = await this.post<{ relayUrl: string }>('admit', { id, revision: binding.revision }, binding.credential);
            if (!this.current(epoch) || new URL(relayUrl).protocol !== 'https:') throw new Refused();
            return relayAddress(relayUrl);
        });
        if (!this.current(epoch)) return running.stop();
        let links: WorkspaceLinks;
        try {
            this.#store.setToggles({ userEnabled: true, instanceEnabled: true, hostRemoteEnabled: true });
            links = new WorkspaceLinks({
                store: this.#store, lock: this.#lock, origin: binding.origin, key,
                validate: grant => this.post('validate', { grant, revision: binding.revision }, binding.credential),
                active: () => this.#running === running && this.active(),
                serve: (pipe, owner) => this.#options.serve(pipe, {
                    ...owner, role: 'owner', origin: binding.origin, revision: this.#state.revision,
                    sharingGeneration: this.#state.sharingGeneration, authenticated() {},
                }),
            });
            if (pair) links.offer(running.route);
        } catch (error) {
            await running.stop().catch(() => {});
            throw error;
        }
        this.#running = running;
        this.#links = links;
        void this.listen(running, links).catch(() => {});
        await this.refresh(epoch);
    }
    private async listen(running: RunningHost, links: WorkspaceLinks) {
        try {
            for await (const pipe of running.pipes) {
                if (!this.active()) pipe.close();
                else void links.receive(pipe).catch(() => pipe.close());
            }
        } finally {
            if (this.#running === running) {
                this.pause();
                this.failed(this.#epoch, Error('Connection dropped'));
            }
        }
    }
    private refresh(epoch: number): Promise<void> {
        if (this.#pending) return this.#pending;
        const mine = this.renew(epoch).finally(() => {
            if (this.#pending === mine) this.#pending = undefined;
        });
        this.#pending = mine;
        return mine;
    }
    private async renew(epoch: number) {
        if (!this.current(epoch) || !this.#running || !this.#state.binding) return;
        const { binding, sharedSince, sharingGeneration } = this.#state;
        const request: RenewRequest = {
            mode: sharedSince ? 'shared' : 'private', revision: binding.revision, sharingGeneration,
            route: this.#running.route, offer: this.#links?.pending, sessions: this.#links?.sessions,
        };
        const started = Date.now();
        const lease = await this.post<HostLease>('renew', request, binding.credential);
        if (!this.current(epoch)) return;
        if (lease.origin !== binding.origin || lease.revision !== binding.revision ||
            !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= Date.now()) throw new Refused();
        if (request.sessions?.length && !Array.isArray(lease.expiredSessions)) throw new Refused();
        if (sharedSince && !lease.sharedAvailable) throw new Refused();
        this.#links?.expire(lease.expiredSessions ?? []);
        lease.expiresAt = Math.min(started + LEASE_MS, lease.expiresAt);
        this.#lease = lease;
        clearTimeout(this.#expiry);
        this.#expiry = setTimeout(() => {
            if (this.#lease !== lease) return;
            this.pause();
            this.connect(false);
        }, Math.max(0, lease.expiresAt - Date.now()));
        if (sharedSince && !this.#gateway?.online) {
            this.endSharing();
            const guest: WorkspaceGateway = this.#gateway = new WorkspaceGateway({
                ...binding, directory: this.#options.directory, key: this.#key!, sharingGeneration,
                active: () => this.#gateway === guest && this.active(),
                lost: () => {
                    if (this.#gateway !== guest) return;
                    this.endSharing();
                    this.failed(epoch, Error('Gateway lost'));
                },
                serve: (pipe, member) => this.#options.serve(pipe, {
                    ...member, role: 'member', origin: binding.origin, revision: this.#state.revision,
                    sharedSince, sharingGeneration,
                }),
            });
            await guest.ready;
            if (!this.current(epoch) || this.#gateway !== guest) return;
            // A live socket alone cannot serve members. On a failed disk check,
            // close it so the next renewal must retry the local configuration.
            try {
                this.#options.configureRemoteAdmin({
                    origin: binding.origin,
                    inviteOrigin: async () => {
                        // A custom name may have been disabled since the previous lease.
                        if (this.#lease?.addressName) {
                            await this.#pending;
                            await this.refresh(epoch);
                        }
                        if (!this.current(epoch) || guest !== this.#gateway || !guest.online || !this.active())
                            throw Error('Sharing unavailable');
                        return this.linkOrigin(binding);
                    },
                    sharedSince, mode: this.#state.registrationMode ?? 'invite_only',
                    saveMode: async mode => {
                        if (!this.active() || guest !== this.#gateway || !guest.online ||
                            !['invite_only', 'disabled', 'open'].includes(mode)) throw Error('Sharing unavailable');
                        this.#state.registrationMode = mode;
                        this.saveRestriction();
                    },
                });
            } catch (error) {
                this.endSharing();
                this.#problem = 'Sharing couldn’t start. Check the free space on this Mac.';
                throw error;
            }
        }
        this.#status = 'ready';
        this.#problem = undefined;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.refresh(epoch).catch(error => this.failed(epoch, error)), RENEW_MS);
    }
    private failed(epoch: number, error: unknown) {
        if (!this.current(epoch)) return;
        if (error instanceof Refused) {
            this.disable();
            if (this.#status !== 'unavailable') this.#status = 'expired';
            return;
        }
        if (!this.active()) this.#status = 'connecting';
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            if (!this.current(epoch)) return;
            if (!this.#running) this.connect(false);
            else void this.refresh(epoch).catch(reason => this.failed(epoch, reason));
        }, 10_000);
    }
    private endSharing(transient = false) {
        const gateway = this.#gateway;
        this.#gateway = undefined;
        gateway?.close(transient);
        this.#options.configureRemoteAdmin(null);
    }
    private pause(transient = true) {
        this.#epoch++;
        clearTimeout(this.#timer);
        clearTimeout(this.#expiry);
        this.#pending = undefined;
        this.#lease = undefined;
        this.endSharing(transient);
        this.#links?.close();
        this.#links = undefined;
        const running = this.#running;
        this.#running = undefined;
        void running?.stop().catch(() => {});
    }
    private forgetDevices() {
        for (const { deviceId } of this.#store.linkedDevices()) {
            this.#lock.lock(deviceId);
            this.#store.removeLinkedDevice(deviceId);
        }
    }
    private disable(notify = true) {
        const binding = this.#state.binding;
        this.pause(false);
        this.#state.binding = undefined;
        this.#state.sharedSince = undefined;
        this.#state.registrationMode = undefined;
        this.#state.sharingGeneration++;
        this.#state.revision++;
        this.#status = 'off';
        this.#problem = undefined;
        if (binding && notify) {
            void this.post('disconnect', { revision: binding.revision }, binding.credential).catch(() => {});
        }
        try {
            this.save();
            this.forgetDevices();
        } catch {
            // If the replacement cannot be written, removing the sealed
            // binding alone keeps startup off. Never stop the local server.
            try { rmSync(this.#file, { force: true }); } catch { /* Report below. */ }
            this.#status = 'unavailable';
        }
    }
    private async sharing(enable: boolean) {
        if (enable && (!this.active() || !this.#lease?.sharedAvailable)) throw Error('Unavailable');
        if ((this.#state.sharedSince !== undefined) === enable) return;
        this.#state.registrationMode = undefined;
        if (!enable && !this.#running) {
            this.#state.sharingGeneration++;
            this.#state.sharedSince = undefined;
            this.saveRestriction();
            return;
        }
        this.endSharing();
        this.#pending = undefined;
        clearTimeout(this.#timer);
        const epoch = ++this.#epoch;
        this.#state.sharingGeneration++;
        this.#state.sharedSince = enable ? Date.now() : undefined;
        if (!enable) this.saveRestriction();
        try {
            await this.refresh(epoch);
            if (this.current(epoch) && enable) this.save();
        } catch (error) {
            if (!this.current(epoch)) return;
            if (error instanceof Refused) {
                this.failed(epoch, error);
                return;
            }
            if (enable) {
                this.endSharing();
                this.#state.sharedSince = undefined;
                this.#state.sharingGeneration++;
                this.saveRestriction();
                void this.refresh(epoch).catch(reason => this.failed(epoch, reason));
                throw error;
            }
            this.failed(epoch, error);
        }
    }
    // The binding identifies the workspace. Links follow the latest lease, even while sharing stays on.
    private linkOrigin(binding: Binding) {
        const name = this.#lease?.addressName;
        if (!name || !validRemoteName(name)) return binding.origin;
        return 'https://' + name + '.' + new URL(workspaceSite(this.#options.directory)).hostname;
    }
    async request(action: RemoteAccessAction | 'sleep' | 'wake', id?: string): Promise<RemoteAccessStatus & { authorizeUrl?: string }> {
        if (this.#closed || (this.#status === 'unavailable' && action !== 'status' && action !== 'disable')) throw Error('Stopped');
        let authorizeUrl: string | undefined;
        switch (action) {
            case 'sleep':
            case 'wake':
                if (this.#state.binding) {
                    this.pause();
                    this.#status = 'connecting';
                    if (action === 'wake') this.connect(false);
                }
                break;
            case 'enable': authorizeUrl = await this.enroll(); break;
            case 'disable': this.disable(); break;
            case 'revoke':
                if (id) {
                    if (this.#links) this.#links.revoke(id);
                    else {
                        this.#lock.lock(id);
                        this.#store.removeLinkedDevice(id);
                    }
                }
                break;
            case 'approve':
            case 'decline': if (id) this.#links?.decide(id, action === 'approve'); break;
            case 'private':
            case 'shared': await this.sharing(action === 'shared'); break;
            case 'allowSleep':
            case 'keepAwake':
                this.#state.keepAwake = action === 'keepAwake';
                this.save();
                break;
            case 'pair': {
                if (this.active() && this.#running && this.#links) {
                    this.#links.offer(this.#running.route);
                    const epoch = this.#epoch;
                    await this.#pending;
                    if (this.current(epoch)) await this.refresh(epoch).catch(error => this.failed(epoch, error));
                }
                break;
            }
        }
        const { binding, sharedSince, keepAwake } = this.#state;
        const ready = this.active() && (!sharedSince || this.#gateway?.online);
        return {
            manageUrl: this.#options.directory + '/remote-access/manage',
            mode: !binding ? 'off' : sharedSince ? 'shared' : 'private',
            state: this.#status === 'ready' && !ready ? 'connecting' : this.#status,
            ...(ready && binding && { origin: this.linkOrigin(binding) }),
            ...(authorizeUrl && { authorizeUrl }),
            devices: this.#store.linkedDevices().map(device => ({
                id: device.deviceId, name: device.name, hostname: new URL(device.origin).hostname,
            })),
            pairing: !!this.#links?.pending || !!this.#links?.approval,
            approval: this.#links?.approval, sharedAvailable: !!this.#lease?.sharedAvailable, keepAwake,
            problem: this.#status === 'unavailable' ? failure : this.#problem,
        };
    }
    close() {
        if (this.#closed) return;
        this.#closed = true;
        this.pause(false);
        this.#key?.privateKey.fill(0);
        this.#store.close();
        this.#envelope.clear();
    }
}
