/**
 * What a linked device gets to see of an answer or an event. Only what is listed here leaves this
 * computer. Folders lose their path, and accounts, other devices and agents that aren't shared are left out.
 */
import type { ApiEvent } from '../../../agent-link/src/contract/index.ts';
import type { AgentBinding, AgentEvent, AgentThread, ApprovalRequest, WorkingDirectoryPolicy } from '../contracts/index.ts';
import { isBirdAppearance, isRecord } from '../contracts/index.ts';
import { profileDisplayName } from '../catalog/reviewed-catalog.ts';
import type { HostState } from '../storage/index.ts';

/** `shared` is asked again for each answer. */
export interface Viewer { deviceId: string; shared(bindingId: string): boolean }

function folder({ path, isDefaultSafeDir, hostConfirmed }: WorkingDirectoryPolicy): WorkingDirectoryPolicy {
    const name = isDefaultSafeDir ? '' : path.split(/[\\/]/).filter(Boolean).at(-1);
    return { path: name || 'Private folder', isDefaultSafeDir, hostConfirmed, accessScopeLabel: '' };
}
function binding(b: AgentBinding): AgentBinding {
    const { localDashboardUrl: _local, ...capabilities } = b.capabilities;
    return {
        id: b.id, schemaVersion: b.schemaVersion, ownerId: b.ownerId, workspaceId: b.workspaceId, hostName: b.hostName, agentKey: b.agentKey,
        displayName: profileDisplayName(b), avatar: b.avatar, profileId: 'default', protocol: b.protocol, status: b.status, capabilities,
        ...(b.canOpenApp === true && { canOpenApp: true }),
        // Keep an unused hatch private on the host.
        bird: b.bird?.mode === 'preset' ? { mode: 'preset', id: b.bird.id } :
            b.bird?.mode === 'hatched' ? b.bird : b.bird?.mode === 'base' ? { mode: 'base' } : undefined,
        workingDirectory: folder(b.workingDirectory), lastFolder: b.lastFolder && folder(b.lastFolder),
        effectiveAccessSummary: '', billingAccountSummary: '', dataDestinationSummary: '',
        hostGeneration: b.hostGeneration, bindingGeneration: b.bindingGeneration, createdAt: b.createdAt,
        lastContactAt: b.lastContactAt, pausedAt: b.pausedAt, restartedFrom: b.restartedFrom,
    };
}
function thread(t: AgentThread): AgentThread {
    return {
        ...t,
        // Screens only ask whether there is one.
        ...(t.remoteSessionId && { remoteSessionId: 'on-host' }),
        ...(t.channelConversationId && { channelConversationId: 'on-host' }),
        ...(t.workingDirectory && { workingDirectory: folder(t.workingDirectory) }),
    };
}
const approval = <T extends ApprovalRequest>(a: T, deviceId: string): T =>
    ({ ...a, resolvedByDeviceId: a.resolvedByDeviceId === deviceId ? deviceId : undefined });

const same = (value: unknown) => value;
const shown: Record<string, (value: never, viewer: Viewer) => unknown> = {
    // The state
    host: ({ hostName, hostGeneration, paused, hostRemoteEnabled, instanceEnabled, userEnabled }: HostState) =>
        ({ hostName, hostGeneration, paused, hostRemoteEnabled, instanceEnabled, userEnabled }),
    toggles: same,
    bindings: (list: AgentBinding[], { shared }) => list.filter(({ id }) => shared(id)).map(binding),
    pastBindings: (list: AgentBinding[], { shared }) => list.filter(({ id }) => shared(id)).map(binding),
    threads: (list: AgentThread[], { shared }) => list.filter(({ bindingId }) => shared(bindingId)).map(thread),
    pastThreads: (list: AgentThread[], { shared }) => list.filter(({ bindingId }) => shared(bindingId)).map(thread),
    needsYou: (list: { bindingId: string }[], { shared }) => list.filter(({ bindingId }) => shared(bindingId)),
    devices: () => [],
    catalog: () => [],
    lastEventId: same,
    // Search
    partial: same,
    results: (list: { thread: AgentThread }[], { shared }) =>
        list.filter((item) => shared(item.thread.bindingId)).map((item) => ({ ...item, thread: thread(item.thread) })),
    // One chat. Access to it was checked before it was read.
    thread,
    opened: (value: unknown) => value === true,
    approvals: (list: ApprovalRequest[], { deviceId }) => list.map((item) => approval(item, deviceId)),
    approval: (item: ApprovalRequest, { deviceId }) => approval(item, deviceId),
    ...Object.fromEntries([
        'messages', 'message', 'preview', 'after', 'partial', 'turns', 'turn', 'activity', 'reasoning', 'partials', 'queue', 'queueRevision',
        'outcome', 'duplicate', 'dataBase64', 'birdImage', 'ok',
        // An agent's choices
        'commands', 'permission', 'canFork', 'models', 'currentModelId', 'effort',
    ].map((name) => [name, same])),
};

export function answerForDevice(value: unknown, viewer: Viewer): unknown {
    if (!isRecord(value)) return null;
    return Object.fromEntries(Object.entries(value).flatMap(([name, part]) => {
        if (name === 'birdAppearance') return typeof value.birdImage === 'string' && isBirdAppearance(part) ? [[name, part]] : [];
        return Object.hasOwn(shown, name) ? [[name, part === undefined ? undefined : shown[name]!(part as never, viewer)]] : [];
    }));
}

export function eventForDevice(item: ApiEvent, { deviceId }: Viewer): ApiEvent {
    if (item.type !== 'event') return item;
    const event = item.event as AgentEvent;
    switch (event.type) {
        case 'session.info':
            return event.workingDirectory ? { ...item, event: { ...event, workingDirectory: folder(event.workingDirectory) } } : item;
        case 'approval.request':
            return { ...item, event: { ...event, approval: approval(event.approval, deviceId) } };
        case 'question.prompt':
            return { ...item, event: { ...event, question: approval(event.question, deviceId) } };
        case 'approval.resolved':
            return event.resolvedByDeviceId === deviceId ? item : { ...item, event: { ...event, resolvedByDeviceId: undefined } };
        default:
            return item;
    }
}
