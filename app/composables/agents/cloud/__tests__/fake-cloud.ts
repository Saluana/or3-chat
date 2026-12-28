/** A made-up server that answers like the real one, for the screens. */
import { createCloudAgents, type CloudMethod } from '../cloudAgents';
import {
    cloudAgentsState, sendCloudTurn, setCloudRoutine,
    type CloudAgent, type CloudAgentsState, type CloudTurn,
} from '~~/shared/mcp/cloud-agents';

export const refuse = (status: number, code: string) => Object.assign(new Error(code), { statusCode: status, data: { data: { code } } });
export function memoryStorage() {
    const values = new Map<string, string>();
    return {
        values,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
    };
}
export const cloudAgentRow = (patch: Partial<CloudAgent> = {}): CloudAgent => ({
    id: 'grok-1', provider: 'grok', name: 'Grok', status: 'active', capabilities: ['inbox.read', 'inbox.reply'],
    delivery: { kind: 'routine', ready: true }, createdAt: 1, ...patch,
});

export function fakeCloud({ agents = [cloudAgentRow()], pageSize = 25, scope = 'owner|workspace' }: {
    agents?: CloudAgent[]; pageSize?: number; scope?: string | null;
} = {}) {
    const turns: Record<string, (CloudTurn & { change: number })[]> = {};
    const server = {
        agents, providers: [{ provider: 'grok', trial: true }] as CloudAgentsState['providers'],
        unavailable: undefined as CloudAgentsState['unavailable'],
        turns, scope: scope as string | null,
        calls: [] as string[],
        /** Runs before an answer. Throwing loses or refuses it. */
        before: undefined as ((method: CloudMethod, path: string) => void | Promise<void>) | undefined,
        /** Runs after the work is done, so throwing loses only the answer. */
        after: undefined as ((method: CloudMethod, path: string) => void | Promise<void>) | undefined,
        change: 0, invites: 0,
        museRecovery: undefined as { requestId: string; stalled: boolean } | undefined,
        add(text: string, patch: Partial<CloudTurn> = {}, id = 'grok-1') {
            const list = (turns[id] ??= []);
            const n = list.length + 1;
            const turn = {
                requestId: `r${n}`, clientId: `c${n}`, text, state: 'queued', alert: 'accepted', createdAt: Date.now(), order: n,
                ...patch, change: ++server.change,
            } satisfies CloudTurn & { change: number };
            list.push(turn);
            return turn;
        },
        update(requestId: string, patch: Partial<CloudTurn>, id = 'grok-1') {
            Object.assign(turns[id]!.find(t => t.requestId === requestId)!, patch, { change: ++server.change });
        },
        answer(requestId: string, text: string, late = false) {
            server.update(requestId, { state: 'replied', reply: { text, at: Date.now(), late } });
        },
        setAgent(id: string, patch: Partial<CloudAgent>) {
            server.agents = server.agents.map(a => a.id === id ? { ...a, ...patch } : a);
            return server.agents.find(a => a.id === id)!;
        },
    };
    const clean = ({ change: _, ...turn }: CloudTurn & { change: number }): CloudTurn => turn;

    function handle(method: CloudMethod, path: string, body: unknown): unknown {
        const url = new URL(path, 'http://cloud.test');
        const [, id = '', part, ref, last] = url.pathname.split('/');
        if (!id) {
            if (method === 'GET') return cloudAgentsState.parse({ providers: server.providers, agents: server.agents, unavailable: server.unavailable });
            const n = ++server.invites;
            const { provider, name } = body as Pick<CloudAgent, 'provider' | 'name'>;
            const expiresAt = Date.now() + 600_000;
            const agent = cloudAgentRow({
                id: `new-${n}`, provider, name, status: 'pending', delivery: { kind: 'routine', ready: false }, createdAt: 100 + n, inviteExpiresAt: expiresAt,
            });
            server.agents = [...server.agents, agent];
            return { agent, code: `CODEXYZ${n}`, endpoint: 'https://or3.example.test/api/mcp', clientId: 'or3-grok', expiresAt };
        }
        const agent = server.agents.find(a => a.id === id);
        if (!agent) throw refuse(404, 'missing');
        const list = (turns[id] ??= []);
        if (part === 'confirm') return server.setAgent(id, { status: 'testing', challenge: undefined });
        if (part === 'routine') {
            if (!setCloudRoutine.safeParse(body).success) throw refuse(400, 'invalid');
            return server.setAgent(id, { delivery: { kind: 'routine', ready: true } });
        }
        if (part === 'setup' && (agent.status === 'active' || agent.status === 'revoked')) throw refuse(409, 'conflict');
        if (part === 'history' || part === 'setup') {
            server.agents = server.agents.filter(a => a.id !== id);
            delete turns[id];
            return { ok: true };
        }
        if (!part) return server.setAgent(id, { status: 'revoked' });
        if (last === 'retry') {
            if (server.museRecovery?.requestId !== ref || !server.museRecovery?.stalled) throw refuse(409, 'conflict');
            server.museRecovery = undefined;
            return { ok: true };
        }
        if (last === 'stop') {
            const turn = list.find(t => t.requestId === ref)!;
            if (turn.state !== 'replied') server.update(ref!, { state: 'stopped' }, id);
            return clean(turn);
        }
        if (ref) {
            const turn = list.find(t => t.clientId === ref);
            if (!turn) throw refuse(404, 'missing');
            return clean(turn);
        }
        if (method === 'POST') {
            const { clientId, text } = sendCloudTurn.parse(body);
            const same = list.find(t => t.clientId === clientId);
            if (same && same.text !== text) throw refuse(409, 'conflict');
            if (same) return clean(same);
            if (agent.status !== 'active') throw refuse(403, 'denied');
            if (list.some(t => t.state === 'queued' || t.state === 'fetched')) throw refuse(409, 'waiting');
            return clean(server.add(text, { clientId }, id));
        }
        const after = url.searchParams.get('after');
        if (after === 'gone') return { turns: [], cursor: 'gone', more: false, reset: true };
        if (after !== null) {
            const changed = list.filter(t => t.change > Number(after)).sort((a, b) => a.change - b.change);
            const page = changed.slice(0, pageSize);
            return { museRecovery: server.museRecovery, turns: page.map(clean), cursor: String(page.at(-1)?.change ?? after), more: changed.length > page.length };
        }
        const before = Number(url.searchParams.get('before') ?? Infinity);
        const older = list.filter(t => t.order < before);
        const page = older.slice(-pageSize);
        return {
            museRecovery: server.museRecovery, turns: page.map(clean), cursor: String(server.change), more: false,
            ...(older.length > page.length && { older: String(page[0]!.order) }),
        };
    }

    const drafts = memoryStorage();
    const codes = memoryStorage();
    let ids = 0;
    const open = () => createCloudAgents({
        async request(method, path, body) {
            server.calls.push(`${method} ${path}`);
            await server.before?.(method, path);
            const answer = structuredClone(handle(method, path, structuredClone(body)));
            await server.after?.(method, path);
            return answer;
        },
        scope: () => server.scope,
        newId: () => `client-${++ids}`,
        drafts, codes,
    });
    return { server, open, drafts, codes };
}
