import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import {
    JournalStore,
    HostAuthority,
    LOCAL_OWNER_ID,
    LOCAL_WORKSPACE_ID,
    pairingProofBytes,
    requestProofBytes,
    type AgentBinding,
    type DeviceScope,
    type SignedRequest,
    type ApprovalRequest,
} from '../../src/index.ts';

export const owner = LOCAL_OWNER_ID;
export const workspaceId = LOCAL_WORKSPACE_ID;
export function binding(id = 'binding', ownerId = owner): AgentBinding {
    return {
        id,
        ownerId,
        workspaceId,
        schemaVersion: 1,
        hostName: 'Test Computer',
        displayName: 'Private Agent',
        profileId: id,
        agentKey: 'simulated',
        protocol: 'acp',
        status: 'connected',
        hostGeneration: 1,
        bindingGeneration: 1,
        createdAt: 1000,
        capabilities: {
            streaming: true,
            files: false,
            attachments: { supported: false },
            cancellation: true,
            approvals: true,
            questions: true,
            sessionResume: false,
            modelSelection: false,
            editableSettings: false,
            scheduling: false,
            proactiveMessages: false,
        },
        workingDirectory: {
            path: '/private/example',
            hostConfirmed: false,
            isDefaultSafeDir: true,
            accessScopeLabel: 'Private',
        },
        effectiveAccessSummary: 'Read notes',
        dataDestinationSummary: 'Local only',
        billingAccountSummary: 'No charge',
    };
}
export function fixture(t: TestContext) {
    const dataDir = mkdtempSync(join(import.meta.dirname, '.test-'));
    let time = 1000;
    const open = () => new JournalStore({ dataDir, hostName: 'Test Computer', now: () => time });
    let store = open();
    let closed = false;
    const close = () => {
        if (!closed) store.close();
        closed = true;
    };
    const reopen = () => {
        close();
        store = open();
        closed = false;
        return store;
    };
    t.after(() => {
        close();
        rmSync(dataDir, { recursive: true, force: true });
    });
    store.setToggles({ userEnabled: true });
    store.createBinding(binding());
    const thread = store.createThread(owner, { bindingId: 'binding', title: 'Private Thread' });
    const queue = (key: string = randomUUID()) =>
        store.storeTurn(owner, {
            threadId: thread.id,
            idempotencyKey: key,
            userText: 'Private Prompt',
            hostGeneration: store.getHostState().hostGeneration,
            bindingGeneration: store.getBinding(owner, 'binding').bindingGeneration,
        }).turn;
    const approval = (kind: 'approval' | 'question' = 'approval') => {
        const turn = queue();
        store.markDispatched(owner, turn.requestId);
        const a: ApprovalRequest = {
            kind,
            approvalId: randomUUID(),
            requestId: turn.requestId,
            bindingId: 'binding',
            threadId: thread.id,
            hostName: 'Test Computer',
            hostGeneration: turn.hostGeneration,
            bindingGeneration: turn.bindingGeneration,
            status: 'pending',
            createdAt: time,
            expiresAt: time + 100,
            action: 'Private operation',
            target: 'Private Target',
            summary: 'Private Summary',
            options:
                kind === 'approval'
                    ? [
                          { id: 'yes', label: 'Allow once', kind: 'allow_once' },
                          { id: 'no', label: 'Deny', kind: 'deny' },
                      ]
                    : [{ id: 'reply', label: 'Reply', kind: 'answer' }],
        };
        store.createApproval(owner, a);
        return { ...a, optionId: kind === 'approval' ? 'yes' : 'reply' };
    };
    return { store, open, close, reopen, thread, queue, approval, dataDir, advance: (ms: number) => (time += ms) };
}
export function keys() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    return {
        claim: (i: { invitationId: string; hostKeyFingerprint: string }) => ({
            deviceName: 'Phone',
            invitationId: i.invitationId,
            publicKeyPem,
            signature: sign(null, pairingProofBytes(i.invitationId, i.hostKeyFingerprint), privateKey),
        }),
        signRequest: (r: Omit<SignedRequest, 'signature'>) => ({
            ...r,
            signature: sign(null, requestProofBytes(r), privateKey),
        }),
    };
}
export function enroll(store: JournalStore, scope?: DeviceScope) {
    const authority = new HostAuthority(store);
    const peer = keys();
    const i = authority.createPairingInvitation({ agentIds: ['binding'], scope });
    const claim = authority.submitPairingClaim(peer.claim(i));
    const device = authority.approvePairingOnHost({
        invitationId: i.invitationId,
        confirmedCode: claim.verificationCode,
    });
    const request = (patch: Partial<Omit<SignedRequest, 'signature'>> = {}) =>
        peer.signRequest({
            hostId: i.hostId,
            deviceId: device.deviceId,
            agentId: 'binding',
            permission: 'chat',
            hostGeneration: device.enrolledHostGeneration,
            deviceGeneration: device.deviceGeneration,
            bindingGeneration: store.getBinding(owner, 'binding').bindingGeneration,
            nonce: randomUUID(),
            timestamp: store.now(),
            payload: 'read',
            ...patch,
        });
    return { authority, device, request, peer };
}
export const toggles = { hostRemoteEnabled: true, instanceEnabled: true, userEnabled: true };
