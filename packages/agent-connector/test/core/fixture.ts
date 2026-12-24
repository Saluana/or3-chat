import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import {
    JournalStore,
    LOCAL_OWNER_ID,
    LOCAL_WORKSPACE_ID,
    type AgentBinding,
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
/** A device as linking leaves it, without going through linking. */
export function linkDevice(store: JournalStore) {
    const deviceId = randomUUID();
    store.addLinkedDevice({
        deviceId, name: 'Safari on iPad', readingKey: randomBytes(32).toString('base64url'), origin: 'https://or3.example',
        sendingKey: { algorithm: 'ed25519', spki: 'x' }, agentIds: ['binding'], approvals: false, lockReading: false,
        linkedAt: store.now(), generation: 1, wrongPins: 0,
    });
    return deviceId;
}
export const toggles = { hostRemoteEnabled: true, instanceEnabled: true, userEnabled: true };
