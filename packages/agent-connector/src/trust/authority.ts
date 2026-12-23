import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import {
    isDeviceScope,
    isIdentifier,
    type DeviceScope,
    type PairingInvitation,
    type TrustedDevice,
} from '../contracts/index.ts';
import type { JournalStore } from '../storage/index.ts';
import { requireCondition as check } from '../storage/host-store.ts';

export const LOCAL_OWNER_ID = 'local-owner';
export const LOCAL_WORKSPACE_ID = 'local-workspace';
const MAX_SKEW = 30_000;
function publicIdentity(pem: string) {
    check(typeof pem === 'string' && pem.length < 1024 && pem.startsWith('-----BEGIN PUBLIC KEY-----'));
    const key = createPublicKey(pem);
    check(key.asymmetricKeyType === 'ed25519');
    const fingerprint = createHash('sha256')
        .update(key.export({ format: 'der', type: 'spki' }))
        .digest('hex');
    return { fingerprint, key, pem: key.export({ format: 'pem', type: 'spki' }).toString() };
}
export function keyFingerprint(pem: string) {
    return publicIdentity(pem).fingerprint;
}
export function pairingProofBytes(invitationId: string, hostKeyFingerprint: string) {
    return Buffer.from(invitationId + hostKeyFingerprint);
}
function verificationCode(invitation: PairingInvitation, peer: string) {
    const digest = createHash('sha256')
        .update(invitation.invitationId + invitation.hostKeyFingerprint + peer)
        .digest();
    const code = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
    return code.slice(0, 3) + '-' + code.slice(3);
}
interface Claim {
    invitationId: string;
    deviceName: string;
    publicKeyPem: string;
    signature: string | Uint8Array;
}
export interface SignedRequest {
    hostId: string;
    deviceId: string;
    agentId: string;
    threadId?: string;
    permission: keyof DeviceScope;
    hostGeneration: number;
    bindingGeneration: number;
    deviceGeneration: number;
    nonce: string;
    timestamp: number;
    /** Exact operation and arguments, to be used only after verification. */
    payload: string;
    signature: string | Uint8Array;
}
export function requestProofBytes(r: Omit<SignedRequest, 'signature'>) {
    return Buffer.from(
        JSON.stringify([
            'or3-request-v2',
            r.hostId,
            r.deviceId,
            r.agentId,
            r.threadId ?? null,
            r.permission,
            r.hostGeneration,
            r.bindingGeneration,
            r.deviceGeneration,
            r.nonce,
            r.timestamp,
            r.payload,
        ]),
    );
}
function signatureBytes(signature: string | Uint8Array) {
    const data = typeof signature === 'string' ? Buffer.from(signature, 'base64') : signature;
    check(data instanceof Uint8Array && data.length === 64);
    return data;
}
/** No relay is exposed. These checks are host-local prerequisites for a future reviewed transport. */
export class HostAuthority {
    readonly store: JournalStore;
    readonly ownerId: string;
    #pending = new Map<
        string,
        {
            generation: number;
            remoteGeneration: number;
            bindings: Map<string, number>;
            invitation: PairingInvitation;
        }
    >();
    #sessions = new Set<{ deviceId: string; generation: number; deviceGeneration: number; close: () => void }>();
    constructor(store: JournalStore, ownerId = LOCAL_OWNER_ID) {
        this.store = store;
        this.ownerId = ownerId;
    }

    createPairingInvitation(input: { agentIds: string[]; scope?: DeviceScope; ttlMs?: number }) {
        const { agentIds, scope = { chat: true, approve: false, admin: false }, ttlMs = 120_000 } = input;
        const host = this.store.getHostState();
        check(
            !host.paused &&
                isDeviceScope(scope) &&
                Array.isArray(agentIds) &&
                agentIds.length > 0 &&
                agentIds.every(isIdentifier) &&
                Number.isSafeInteger(ttlMs) &&
                ttlMs > 0 &&
                ttlMs <= 120_000,
        );
        for (const id of agentIds) this.store.requireActiveBinding(this.ownerId, id);
        for (const [id, entry] of this.#pending)
            if (entry.invitation.expiresAt <= this.store.now()) this.#pending.delete(id);
        const invitation: PairingInvitation = {
            hostId: host.hostId,
            hostName: host.hostName,
            hostPublicKeyPem: host.hostPublicKeyPem,
            hostKeyFingerprint: keyFingerprint(host.hostPublicKeyPem),
            invitationId: randomUUID(),
            agentIds: [...new Set(agentIds)],
            scope: { chat: scope.chat, approve: scope.approve, admin: scope.admin },
            verificationCode: '',
            expiresAt: this.store.now() + ttlMs,
            consumed: false,
        };
        this.#pending.set(invitation.invitationId, {
            generation: host.hostGeneration,
            remoteGeneration: host.remoteGeneration,
            invitation,
            bindings: new Map(
                agentIds.map((id) => [id, this.store.requireActiveBinding(this.ownerId, id).bindingGeneration]),
            ),
        });
        return structuredClone(invitation);
    }
    private pending(id: string) {
        const entry = this.#pending.get(id);
        const host = this.store.getHostState();
        check(
            entry &&
                !host.paused &&
                entry.generation === host.hostGeneration &&
                entry.remoteGeneration === host.remoteGeneration &&
                !entry.invitation.consumed &&
                entry.invitation.expiresAt > this.store.now(),
            'invitation_unavailable',
        );
        for (const [id, generation] of entry.bindings)
            check(
                this.store.requireActiveBinding(this.ownerId, id).bindingGeneration === generation,
                'stale_authority',
            );
        return entry.invitation;
    }
    submitPairingClaim(claim: Claim) {
        const i = this.pending(claim.invitationId);
        check(!i.pendingPeer && isIdentifier(claim.deviceName));
        const peer = publicIdentity(claim.publicKeyPem);
        check(!this.store.isRevoked(peer.fingerprint) && peer.fingerprint !== i.hostKeyFingerprint);
        check(
            verify(
                null,
                pairingProofBytes(i.invitationId, i.hostKeyFingerprint),
                peer.key,
                signatureBytes(claim.signature),
            ),
            'invalid_proof',
        );
        i.pendingPeer = {
            deviceName: claim.deviceName,
            publicKeyPem: peer.pem,
            keyFingerprint: peer.fingerprint,
            proofVerified: true,
        };
        i.verificationCode = verificationCode(i, peer.fingerprint);
        return structuredClone(i);
    }
    approvePairingOnHost(input: { invitationId: string; confirmedCode: string }): TrustedDevice {
        return this.store.transaction(() => {
            const i = this.pending(input.invitationId);
            const peer = i.pendingPeer;
            check(peer?.proofVerified && i.verificationCode === input.confirmedCode, 'confirmation_required');
            for (const id of i.agentIds) this.store.requireActiveBinding(this.ownerId, id);
            const host = this.store.getHostState();
            const device: TrustedDevice = {
                deviceId: randomUUID(),
                name: peer.deviceName,
                publicKeyPem: peer.publicKeyPem,
                keyFingerprint: peer.keyFingerprint,
                scope: i.scope,
                agentIds: i.agentIds,
                enrolledAt: this.store.now(),
                enrolledHostGeneration: host.hostGeneration,
                enrolledRemoteGeneration: host.remoteGeneration,
                deviceGeneration: 1,
            };
            this.store.enrollDevice(device);
            i.consumed = true;
            this.#pending.delete(i.invitationId);
            return device;
        });
    }
    /** Verify the actual signed bytes and consume the nonce under the same database lock. */
    authorizeRequest(r: SignedRequest) {
        return this.store.transaction(() => {
            const host = this.store.getHostState();
            check(
                r.hostId === host.hostId &&
                    r.hostGeneration === host.hostGeneration &&
                    ['chat', 'approve', 'admin'].includes(r.permission) &&
                    isIdentifier(r.nonce) &&
                    typeof r.payload === 'string',
            );
            check(
                Number.isSafeInteger(r.timestamp) && Math.abs(this.store.now() - r.timestamp) <= MAX_SKEW,
                'stale_request',
            );
            check(
                isIdentifier(r.deviceId) &&
                    isIdentifier(r.agentId) &&
                    (r.threadId === undefined || isIdentifier(r.threadId)),
            );
            const device = this.store.requireDevice(r.deviceId, r.agentId, r.permission);
            const binding = this.store.requireActiveBinding(this.ownerId, r.agentId);
            check(
                binding.bindingGeneration === r.bindingGeneration &&
                    device.deviceGeneration === r.deviceGeneration,
                'stale_authority',
            );
            if (r.threadId !== undefined)
                check(this.store.getThread(this.ownerId, r.threadId).bindingId === r.agentId);
            check(
                verify(
                    null,
                    requestProofBytes(r),
                    publicIdentity(device.publicKeyPem).key,
                    signatureBytes(r.signature),
                ),
                'invalid_proof',
            );
            this.store.consumeNonce(device, r.nonce, r.timestamp + MAX_SKEW);
            return device;
        });
    }
    /** Transports must reauthorize each operation, even on an open connection. */
    trackSession(device: TrustedDevice, close: () => void) {
        const session = {
            deviceId: device.deviceId,
            generation: this.store.getHostState().hostGeneration,
            deviceGeneration: device.deviceGeneration,
            close,
        };
        this.#sessions.add(session);
        return () => this.#sessions.delete(session);
    }
    refreshSessions() {
        const host = this.store.getHostState();
        for (const s of this.#sessions) {
            if (
                host.paused ||
                !host.hostRemoteEnabled ||
                !host.userEnabled ||
                !host.instanceEnabled ||
                s.generation !== host.hostGeneration ||
                !this.store
                    .listDevices()
                    .some(
                        (d) =>
                            d.deviceId === s.deviceId &&
                            d.revokedAt === undefined &&
                            d.deviceGeneration === s.deviceGeneration,
                    )
            ) {
                this.#sessions.delete(s);
                try {
                    s.close();
                } catch {
                    /* Already fenced in storage. */
                }
            }
        }
    }
    updateDeviceScope(deviceId: string, scope: DeviceScope, agentIds: string[]) {
        for (const id of agentIds) this.store.requireActiveBinding(this.ownerId, id);
        const device = this.store.updateDeviceScope(deviceId, scope, agentIds);
        this.refreshSessions();
        return device;
    }
    removeDevice(deviceId: string) {
        this.store.removeDevice(deviceId);
        this.refreshSessions();
    }
    stopAllRemoteAccess() {
        const host = this.store.stopAllRemoteAccess();
        this.#pending.clear();
        this.refreshSessions();
        return host;
    }
}
export { HostAuthority as Authority };

/** Text stays inert even if it looks like a command, JSON decision or approval card. */
export function sanitizeUntrustedTextBoundary(text: unknown) {
    check(typeof text === 'string' && text.trim() && text.length <= 64_000, 'invalid_message');
    return { type: 'chat' as const, text };
}
