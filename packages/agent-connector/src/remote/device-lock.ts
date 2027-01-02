/**
 * Unlocking. Who may send right now is kept in memory, so restarting the connector locks every device.
 * The count of wrong PINs is on disk and goes up before a PIN is checked, so neither a restart nor many
 * tries at once give anyone more than five.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import {
    CHALLENGE_MS, isUnlockMinutes, PIN_TRIES, UNLOCK_MS, type UnlockMinutes,
    type ChallengeAnswer, type ChallengePurpose, type ChallengeRefusal, type LockState, type PasskeyJson,
} from '../../../agent-link/src/contract/index.ts';
import { isEasyPin } from '../../../agent-link/src/secure/pin.ts';
import type { JournalStore, LinkedDeviceRecord, UnlockMethod } from '../storage/index.ts';

const random = (bytes: number) => randomBytes(bytes).toString('base64url');
/** About a tenth of a second and 32 MB for each try. */
const slowHash = (pin: string, salt: string) => new Promise<Buffer>((resolve, reject) =>
    scrypt(pin, Buffer.from(salt, 'base64url'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
        (error, hash) => error ? reject(error) : resolve(hash)));
/** A clock that was set back by more than this ends the unlocked time. */
const CLOCK_SLACK_MS = 60_000;

/** macOS asks the person at this computer. True only for a yes. */
type AskMac = (origin: string, signal?: AbortSignal) => Promise<boolean>;

type AskUpgrade = (name: string, signal: AbortSignal) => Promise<boolean>;

export class DeviceLock {
    #store: JournalStore;
    #ticks: () => number;
    #changed: (deviceId: string) => void;
    #askMac: AskMac;
    #sends = new Map<string, { at: number; tick: number; duration: number }>();
    /** `ticks` only ever goes forward, whatever happens to the clock on the wall. */
    constructor(store: JournalStore, changed: (deviceId: string) => void, ticks = () => performance.now(), askMac: AskMac = async () => false) {
        this.#askMac = askMac;
        this.#store = store;
        this.#changed = changed;
        this.#ticks = ticks;
    }
    private remaining(deviceId: string) {
        const last = this.#sends.get(deviceId);
        if (!last) return 0;
        const passed = this.#store.now() - last.at;
        const left = passed < -CLOCK_SLACK_MS ? 0 : last.duration - Math.max(passed, this.#ticks() - last.tick, 0);
        if (left <= 0) this.#sends.delete(deviceId);
        return left;
    }
    state({ deviceId, method, wrongPins }: LinkedDeviceRecord): LockState {
        if (wrongPins >= PIN_TRIES) return { state: 'blocked' };
        if (!method) return { state: 'setup' };
        const remainingMs = Math.round(this.remaining(deviceId));
        if (remainingMs > 0) return { state: 'unlocked', method: method.kind, until: this.#store.now() + remainingMs, remainingMs };
        return { state: 'locked', method: method.kind, ...(wrongPins > 0 && { triesLeft: PIN_TRIES - wrongPins }) };
    }
    isUnlocked(device: LinkedDeviceRecord) {
        return this.state(device).state === 'unlocked';
    }
    /** Only a new proof can start a longer unlock period. */
    unlock({ deviceId, unlockMinutes }: LinkedDeviceRecord) {
        const duration = isUnlockMinutes(unlockMinutes) ? unlockMinutes * 60_000 : UNLOCK_MS;
        this.#sends.set(deviceId, { at: this.#store.now(), tick: this.#ticks(), duration });
        this.#changed(deviceId);
    }
    /** Sending resets the clock without changing the period chosen at unlock. */
    extend(deviceId: string) {
        const last = this.#sends.get(deviceId);
        if (!last || this.remaining(deviceId) <= 0) return;
        last.at = this.#store.now();
        last.tick = this.#ticks();
        this.#changed(deviceId);
    }
    shorten(deviceId: string, minutes: UnlockMinutes) {
        const last = this.#sends.get(deviceId);
        if (!last || last.duration <= minutes * 60_000) return;
        last.duration = minutes * 60_000;
        this.#changed(deviceId);
    }
    lock(deviceId: string) {
        if (this.#sends.delete(deviceId)) this.#changed(deviceId);
    }
    /** For one connection. Its challenges and approvals are worth nothing on another one. */
    challenges(deviceId: string, askUpgrade: AskUpgrade, passkeyName?: string) {
        return new Challenges(this.#store, this, deviceId, this.#ticks, () => this.#changed(deviceId), this.#askMac, askUpgrade, passkeyName);
    }
}

interface PinUpgrade { hash: string; generation: number; endsAt: number }
interface Open { purpose: ChallengePurpose; challenge?: string; endsAt: number; upgrade?: PinUpgrade }

export class Challenges {
    #store: JournalStore;
    #lock: DeviceLock;
    #deviceId: string;
    #ticks: () => number;
    #changed: () => void;
    #askMac: AskMac;
    #askUpgrade: AskUpgrade;
    #upgrade?: PinUpgrade;
    #asking = false;
    #open = new Map<string, Open>();
    #approved = new Map<string, { request: string; endsAt: number }>();
    #passkeyName?: string;
    constructor(store: JournalStore, lock: DeviceLock, deviceId: string, ticks: () => number, changed: () => void, askMac: AskMac, askUpgrade: AskUpgrade, passkeyName?: string) {
        this.#passkeyName = passkeyName;
        this.#askUpgrade = askUpgrade;
        this.#askMac = askMac;
        this.#store = store;
        this.#lock = lock;
        this.#deviceId = deviceId;
        this.#ticks = ticks;
        this.#changed = changed;
    }
    async ask(purpose: ChallengePurpose): Promise<{ challengeId: string; expiresInMs: number; options?: PasskeyJson } | ChallengeRefusal> {
        const device = this.#store.linkedDevice(this.#deviceId);
        if (!device || device.wrongPins >= PIN_TRIES) return 'blocked';
        const { method } = device;
        const upgrade = purpose.purpose === 'setup' ? this.#upgrade : undefined;
        if (purpose.purpose === 'setup') {
            this.#upgrade = undefined;
            if (method && !upgrade) return 'setup_required';
            if (upgrade && !this.canReplace(device, upgrade)) return 'challenge_expired';
        } else if (!method) return 'setup_required';
        if (purpose.purpose === 'approve' && !device.approvals) return 'approvals_off';
        if (purpose.purpose === 'approve' && method?.kind !== 'passkey') return 'passkey_required';
        const options = await this.options(device, purpose);
        // A person has one window open at a time. Older questions make room.
        if (this.#open.size >= 4) this.#open.delete(this.#open.keys().next().value!);
        const challengeId = random(16);
        this.#open.set(challengeId, { purpose, upgrade, challenge: options?.challenge, endsAt: this.#ticks() + CHALLENGE_MS });
        return { challengeId, expiresInMs: CHALLENGE_MS, ...(options && { options: { ...options } }) };
    }
    private async options({ origin, method }: LinkedDeviceRecord, { purpose }: ChallengePurpose) {
        const rpID = new URL(origin).hostname;
        const common = { rpID, timeout: CHALLENGE_MS };
        if (purpose === 'setup') {
            const { generateRegistrationOptions } = await import('@simplewebauthn/server');
            const { hostName } = this.#store.getHostState();
            const userName = this.#passkeyName ?? `Agents on ${hostName}`;
            return generateRegistrationOptions({
                ...common, rpName: 'OR3', userName, userDisplayName: userName, attestationType: 'none',
                authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
            });
        }
        if (method?.kind !== 'passkey') return;
        const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
        return generateAuthenticationOptions({
            ...common, userVerification: 'required', allowCredentials: [{ id: method.id, transports: method.transports as never }],
        });
    }
    /** `approval` is good for one request, the one that was asked about. */
    async answer(challengeId: string, answer: ChallengeAnswer, signal?: AbortSignal): Promise<{ approval?: string } | ChallengeRefusal> {
        const open = this.#open.get(challengeId);
        // Used up whatever comes next.
        this.#open.delete(challengeId);
        const device = this.#store.linkedDevice(this.#deviceId);
        if (!device || device.wrongPins >= PIN_TRIES) return 'blocked';
        if (!open || open.endsAt <= this.#ticks()) return 'challenge_expired';
        if (answer.kind === 'pin' && answer.replacePin) {
            if (open.purpose.purpose !== 'unlock' || device.method?.kind !== 'pin' || this.#asking) return 'not_confirmed';
            this.#asking = true;
            this.#upgrade = undefined;
            try {
                const refused = await this.checkPin(answer.pin);
                if (refused) return refused;
                const remaining = Math.ceil(open.endsAt - this.#ticks());
                if (remaining <= 0 || signal?.aborted) return 'challenge_expired';
                const timeout = AbortSignal.timeout(remaining);
                const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
                if (!await this.#askUpgrade(device.name, stop)) return 'not_confirmed';
                if (stop.aborted || open.endsAt <= this.#ticks()) return 'challenge_expired';
                const current = this.#store.linkedDevice(this.#deviceId);
                const grant = { hash: device.method.hash, generation: device.generation, endsAt: this.#ticks() + CHALLENGE_MS };
                if (!current || !this.canReplace(current, grant)) return 'challenge_expired';
                this.#upgrade = grant;
                return {};
            } finally {
                this.#asking = false;
            }
        }
        const refused = await this.check(device, open, answer, signal);
        if (refused) return refused;
        // Linked, allowed and answered in time are asked again: checking took a moment.
        const now = this.#store.linkedDevice(this.#deviceId);
        if (!now) return 'blocked';
        // What setting up saved stays saved. The person then unlocks with it.
        if (open.endsAt <= this.#ticks()) return 'challenge_expired';
        if (open.purpose.purpose !== 'approve') {
            this.#lock.unlock(now);
            return {};
        }
        if (!now.approvals) return 'approvals_off';
        const approval = random(16);
        this.#approved.set(approval, { request: open.purpose.request, endsAt: this.#ticks() + CHALLENGE_MS });
        return { approval };
    }
    /** Once. */
    wasApproved(approval: string | undefined, request: string) {
        const found = approval === undefined ? undefined : this.#approved.get(approval);
        if (found) this.#approved.delete(approval!);
        return !!found && found.request === request && found.endsAt > this.#ticks();
    }
    private save(change: (device: LinkedDeviceRecord) => void) {
        try {
            this.#store.changeLinkedDevice(this.#deviceId, change);
            return true;
        } catch {
            return false;
        } finally {
            this.#changed();
        }
    }
    private canReplace(device: LinkedDeviceRecord, grant: PinUpgrade) {
        return device.method?.kind === 'pin' && device.method.hash === grant.hash && device.wrongPins === 0 &&
            device.generation === grant.generation && grant.endsAt > this.#ticks();
    }
    private async setUp({ origin }: LinkedDeviceRecord, { challenge, upgrade, endsAt }: Open, answer: Exclude<ChallengeAnswer, { kind: 'mac' }>): Promise<ChallengeRefusal | undefined> {
        let method: UnlockMethod;
        if (answer.kind === 'pin') {
            if (upgrade) return 'passkey_required';
            if (isEasyPin(answer.pin)) return 'pin_too_easy';
            const salt = random(16);
            method = { kind: 'pin', salt, hash: (await slowHash(answer.pin, salt)).toString('base64url') };
        } else {
            try {
                const { verifyRegistrationResponse } = await import('@simplewebauthn/server');
                const { verified, registrationInfo } = await verifyRegistrationResponse({
                    response: answer.response as never, expectedChallenge: challenge!, expectedOrigin: origin,
                    expectedRPID: new URL(origin).hostname, requireUserVerification: true,
                });
                if (!verified) return 'passkey_failed';
                const { id, publicKey, counter, transports } = registrationInfo.credential;
                method = {
                    kind: 'passkey', id, publicKey: Buffer.from(publicKey).toString('base64url'), counter,
                    ...(Array.isArray(transports) && { transports: transports.filter((item) => typeof item === 'string').slice(0, 8) }),
                };
            } catch {
                return 'passkey_failed';
            }
        }
        // Another tab may have been first.
        const saved = this.save((device) => {
            if (endsAt <= this.#ticks() || device.wrongPins >= PIN_TRIES) throw Error('expired');
            if (upgrade) {
                if (!this.canReplace(device, upgrade)) throw Error('changed');
                // A legacy PIN device might have a stale approvals flag. Require a fresh opt-in.
                device.approvals = false;
            } else if (device.method) throw Error('already_set_up');
            device.method = method;
            device.wrongPins = 0;
        });
        return saved ? undefined : 'challenge_expired';
    }
    private check(device: LinkedDeviceRecord, open: Open, answer: ChallengeAnswer, signal?: AbortSignal) {
        if (answer.kind === 'mac') return this.checkMac(device, open, signal);
        if (open.purpose.purpose === 'setup') return this.setUp(device, open, answer);
        if (answer.kind === 'passkey') return this.checkPasskey(device, open, answer.response);
        return open.purpose.purpose === 'approve' ? 'passkey_required' : this.checkPin(answer.pin);
    }
    /** Whatever the page says, only the answer from macOS counts. Approving has its own question. */
    private async checkMac({ origin, method }: LinkedDeviceRecord, { purpose }: Open, signal?: AbortSignal): Promise<ChallengeRefusal | undefined> {
        if (method?.kind !== 'mac' || purpose.purpose !== 'unlock') return 'passkey_failed';
        return await this.#askMac(origin, signal) ? undefined : 'not_confirmed';
    }
    private async checkPin(pin: string): Promise<ChallengeRefusal | undefined> {
        let method: UnlockMethod | undefined;
        const counted = this.save((device) => {
            method = device.method;
            if (method?.kind !== 'pin' || device.wrongPins >= PIN_TRIES) throw Error('refused');
            device.wrongPins++;
        });
        if (method?.kind !== 'pin') return 'passkey_required';
        if (!counted) return 'blocked';
        const { salt, hash } = method;
        const right = timingSafeEqual(await slowHash(pin, salt), Buffer.from(hash, 'base64url'));
        if (!right) {
            const device = this.#store.linkedDevice(this.#deviceId);
            return !device || device.wrongPins >= PIN_TRIES ? 'blocked' : 'wrong_pin';
        }
        return this.save((device) => {
            if (device.method?.kind !== 'pin' || device.method.hash !== hash) throw Error('changed');
            device.wrongPins = 0;
        }) ? undefined : 'challenge_expired';
    }
    private async checkPasskey({ origin, method }: LinkedDeviceRecord, { challenge }: Open, response: PasskeyJson): Promise<ChallengeRefusal | undefined> {
        if (method?.kind !== 'passkey' || !challenge || response.id !== method.id) return 'passkey_failed';
        const { id, publicKey, counter, transports } = method;
        try {
            const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
            const { verified, authenticationInfo } = await verifyAuthenticationResponse({
                response: response as never, expectedChallenge: challenge, expectedOrigin: origin,
                expectedRPID: new URL(origin).hostname, requireUserVerification: true,
                credential: { id, publicKey: new Uint8Array(Buffer.from(publicKey, 'base64url')), counter, transports: transports as never },
            });
            if (!verified || !authenticationInfo.userVerified) return 'passkey_failed';
            const { newCounter } = authenticationInfo;
            // Synced passkeys always say 0. One that counts must go up, or it may have been copied.
            return this.save((device) => {
                if (device.method?.kind !== 'passkey' || device.method.id !== id ||
                    (Math.max(newCounter, device.method.counter) > 0 && newCounter <= device.method.counter)) throw Error('refused');
                device.method.counter = newCounter;
            }) ? undefined : 'passkey_failed';
        } catch {
            return 'passkey_failed';
        }
    }
}
