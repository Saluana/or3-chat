import { randomUUID } from 'node:crypto';
import { isIdentifier, isRecord, type AgentSubagent } from '../../contracts/index.ts';
import type { ToolActivityEvent } from '../types.ts';
import { mergeToolCall, oneLine, type AcpToolCall } from './permissions.ts';

type Activity = Pick<ToolActivityEvent, 'type' | 'toolCallId' | 'title' | 'toolKind' | 'status' | 'subagent' | 'parentToolCallId'>;

interface Child {
    rootId: string;
    parentId: string;
    agent: AgentSubagent;
    description?: string;
    status: Activity['status'];
    calls: Map<string, { id: string; call: AcpToolCall }>;
}

/** ACP child sessions have their own tool ID namespace. Only project activity
 * from an announced child. Its transcript, prompts and config never become the parent's. */
export class SubagentActivity {
    private children = new Map<string, Child>();

    clear() {
        this.children.clear();
    }

    closeRoot(rootId: string) {
        for (const [id, child] of this.children) {
            if (child.rootId === rootId) this.children.delete(id);
        }
    }

    rootOf(id: string) {
        return this.children.get(id)?.rootId;
    }

    update(parentId: string, update: unknown, redact: (text: string) => string): Activity | undefined {
        if (!isRecord(update)) return;
        const id = update.sessionId;
        if (!isIdentifier(id) || id === parentId) return;
        const parent = this.children.get(parentId);
        let child = this.children.get(id);
        if (!child) {
            if (this.children.size >= 1024) return;
            child = {
                rootId: parent?.rootId ?? parentId,
                parentId,
                agent: { id: randomUUID(), name: 'Subagent', parentId: parent?.agent.id },
                status: 'running',
                calls: new Map(),
            };
            this.children.set(id, child);
        } else if (child.parentId !== parentId) return;
        else if (!update.title && !update.description && !update.state) return;

        if (typeof update.title === 'string') {
            child.agent = { ...child.agent, name: oneLine(redact(update.title), 100) || 'Subagent' };
        }
        if (typeof update.description === 'string') child.description = oneLine(redact(update.description), 350);
        const state = isRecord(update.state) ? update.state : undefined;
        if (state?.state === 'idle') {
            child.status = state.error || (state.stopReason && state.stopReason !== 'end_turn') ? 'failed' : 'completed';
            child.calls.clear();
        } else if (state?.state === 'running' || state?.state === 'requires_action') child.status = 'running';

        return {
            type: 'tool.activity', toolKind: 'subagent', toolCallId: 'subagent:' + child.agent.id,
            parentToolCallId: parent ? 'subagent:' + parent.agent.id : undefined,
            subagent: child.agent, title: child.description || child.agent.name, status: child.status,
        };
    }

    tool(id: string, update: AcpToolCall, redact: (text: string) => string): Activity | undefined {
        const child = this.children.get(id);
        if (!child || !isIdentifier(update.toolCallId)) return;
        const previous = child.calls.get(update.toolCallId);
        const toolCallId = previous?.id ?? randomUUID();
        const call = mergeToolCall(previous?.call, update);
        // Retain only the display fields needed for incremental updates.
        child.calls.set(update.toolCallId, {
            id: toolCallId, call: { kind: call.kind, title: call.title, status: call.status },
        });
        return {
            type: 'tool.activity', toolKind: oneLine(redact(String(call.kind || 'tool')), 64), toolCallId,
            title: oneLine(redact(String(call.title || 'Tool'))),
            parentToolCallId: 'subagent:' + child.agent.id, subagent: child.agent,
            status: call.status === 'completed' || call.status === 'failed' ? call.status : 'running',
        };
    }
}
