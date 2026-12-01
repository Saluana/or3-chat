import { createHash, randomUUID } from 'node:crypto';
import { CONNECTOR_APPROVAL_WAIT_MS, connectorApproval, type CloudConnectorAction,
    type ConnectorApproval, type ConnectorRequestCard, type ConnectorJobTarget, type ConnectorJobStatus } from '~~/shared/chat/cloud-connectors';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { denied, type ConnectorAccess } from './access';
import type { openSettings, Service } from './store';
import type { RemoteConnectorJob } from './async-jobs';

type Settings = ReturnType<typeof openSettings>;
type Binding = { requestId: string; revision: string; grant: string; fingerprint: string; expiresAt: number };
type Job = RemoteConnectorJob & { toolName: string; deadline: number; nextCheck: number; outcome?: ConnectorJobStatus };
type ApprovalRecord = Binding & { phase: 'pending' | 'sending' | 'settled' | 'canceled'; result?: string; job?: Job };
export type ActionReview = { card: ConnectorRequestCard; target: ConnectorApproval; args: Record<string, unknown> };

function approvalKey(access: ConnectorAccess, threadId: string, card: ConnectorRequestCard, connectorId: string) {
    const hash = createHash('sha256').update(JSON.stringify([
        access.workspaceId, access.userId, threadId, card.messageId, card.callId, connectorId,
    ])).digest('hex');
    return 'chat.connectors.action-approval.' + hash;
}

export async function prepareConnectorApproval(settings: Settings, access: ConnectorAccess,
    input: { threadId: string; card: ConnectorRequestCard; args: Record<string, unknown> },
    service: Service, action: CloudConnectorAction, grant: string, alwaysAsk: boolean) {
    const key = approvalKey(access, input.threadId, input.card, service.id);
    const current = await settings.read<ApprovalRecord | null>(key, null);
    const fingerprint = toolCallFingerprint(action.toolName, JSON.stringify(input.args));
    if (current.value && (current.value.phase !== 'pending' || current.value.revision !== service.revision ||
        current.value.grant !== grant || current.value.fingerprint !== fingerprint || !(current.value.expiresAt > Date.now()))) throw denied();
    const requestId = current.value?.requestId ?? randomUUID();
    if (!current.value)
        await settings.write(key, current.raw, { requestId, revision: service.revision, grant, fingerprint,
            expiresAt: Date.now() + CONNECTOR_APPROVAL_WAIT_MS + 10_000, phase: 'pending' });
    return connectorApproval({ requestId, connectorId: service.id, revision: service.revision, grant,
        threadId: input.threadId, toolName: action.toolName, service: service.name, action: action.label, alwaysAsk });
}

export async function actionApprovalReceipt(settings: Settings, access: ConnectorAccess, input: ActionReview) {
    // The running assistant is local until the turn finishes. The server-minted
    // receipt binds the exact action and arguments to this actor, chat and card.
    const { target, card } = input;
    const key = approvalKey(access, target.threadId, card, target.connectorId);
    const current = await settings.read<ApprovalRecord | null>(key, null);
    const record = current.value;
    if (!record || record.requestId !== target.requestId || record.revision !== target.revision ||
        record.grant !== target.grant || record.fingerprint !== toolCallFingerprint(target.toolName, JSON.stringify(input.args))) throw denied();
    const sending: ApprovalRecord = { ...record, phase: 'sending' };
    const transition = (next: ApprovalRecord) => {
        if (record.phase !== 'pending') throw denied();
        return settings.write(key, current.raw, next);
    };
    return {
        record,
        claim: () => {
            if (!(record.expiresAt > Date.now())) throw denied();
            return transition(sending);
        },
        cancel: async () => {
            if (record.phase !== 'canceled') await transition({ ...record, phase: 'canceled' });
        },
        conclude: (result: string, job?: Job) => settings.write(key, JSON.stringify(sending), { ...record, phase: 'settled', result, job }),
    };
}


/** The only mutable part of an async receipt is the read-only observation. The original dispatch remains settled. */
export async function readConnectorJobReceipt(settings: Settings, access: ConnectorAccess, target: ConnectorJobTarget, card: ConnectorRequestCard) {
    const key = approvalKey(access, target.threadId, card, target.connectorId);
    const current = await settings.read<ApprovalRecord | null>(key, null);
    const record = current.value;
    const job = record?.job;
    if (record?.phase !== 'settled' || !job || record.requestId !== target.requestId || job.toolName !== target.toolName) throw denied();
    return { record, job, save: async (next: Job) => {
        await settings.write(key, current.raw, { ...record, job: next });
    } };
}
