/**
 * Cloud agents as the screens see them: who is connected, each private chat, its draft and its one waiting message.
 * The server keeps the chat. Nothing here depends on the agents of a computer.
 *
 * Every answer checks `epoch`, so work begun before a sign-out or a switch never lands in the next account.
 */
import { reactive } from 'vue';
import { attachment, attachments, type CloudAttachment } from '~~/shared/mcp/attachments';
import {
    CLOUD_TEXT_BYTES, cloudAgent, cloudAgentsState, cloudError, cloudInvitation, cloudTurn, cloudTurnsPage, isCloudText,
    type CloudAgent, type CloudAgentsState, type CloudError, type CloudInvitation, type CloudProvider, type CloudTurn,
} from '~~/shared/mcp/cloud-agents';

export type CloudMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export interface CloudAgentsOptions {
    /** Rejects with `status`, absent when nothing answered, and the server's `code`. */
    request(method: CloudMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
    /** The signed-in person and the open workspace. Null when nobody is signed in. */
    scope(): string | null;
    newId(): string;
    drafts?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
    /** This tab only, for the code that was just shown. */
    codes?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}

/** A message that left the box and that the server hasn't confirmed. */
export interface CloudOutgoing { clientId: string; text: string; at: number; unsure?: boolean; files?: CloudAttachment[]; hadFiles?: boolean }
export interface CloudChat {
    turns: CloudTurn[];
    cursor?: string;
    older?: string;
    loaded: boolean;
    loading: boolean;
    loadingOlder: boolean;
    /** Why the chat couldn't be read. What was read stays. */
    error: string;
    draft: string;
    files: CloudAttachment[];
    outgoing?: CloudOutgoing;
    /** Why the last message came back. */
    sendError: string;
    checking: boolean;
    stopping: boolean;
    /** Up to where the answers have been on the screen here. */
    seen: number;
}
type Saved = Pick<CloudChat, 'draft' | 'outgoing' | 'seen'> & {
    /** Came back unsent. The same words go out under the same ID, so they can't arrive twice. */
    returned?: CloudOutgoing;
};
export type CloudResult = { ok: true } | { ok: false; error: string };

const PROVIDERS: Record<CloudProvider, { name: string; service: string }> = {
    grok: { name: 'Grok', service: 'Grok' },
    chatgpt: { name: 'ChatGPT Dot', service: 'ChatGPT' },
    muse: { name: 'Muse', service: 'Meta' },
};
export const DOT_REQUEST = 'Subscribe to inbox.message in the OR3 plugin. Whenever it arrives, call inbox_read. ' +
    'If the requestId matches the event, answer the message using inbox_reply with that requestId. ' +
    'For a six-digit test message, reply with just those digits. If the inbox is empty, do nothing.';
export const providerName = (provider: CloudProvider) => PROVIDERS[provider].name;
/** Whose service the messages go to. */
export const providerService = (provider: CloudProvider) => PROVIDERS[provider].service;

const ERRORS: Record<CloudError, string> = {
    invalid: 'That didn’t work. Check it and try again.',
    too_long: 'This message is too long. Shorten it, then send it again.',
    waiting: 'Your last message is still waiting for an answer.',
    conflict: 'Something changed in the meantime. Try again.',
    missing: 'This isn’t there anymore.',
    expired: 'This took too long. Start again.',
    denied: 'You can’t do that in this workspace.',
    limited: 'Too many tries. Wait a minute, then try again.',
    unavailable: 'This isn’t available right now. Try again in a moment.',
};
export const OFFLINE = 'Can’t reach OR3 right now. Check your connection, then try again.';

export interface CloudFailure { status?: number; code?: CloudError }
export function readFailure(error: unknown): CloudFailure {
    const { status, statusCode, code, data } = (error ?? {}) as {
        status?: number; statusCode?: number; code?: unknown; data?: { code?: unknown; data?: { code?: unknown } };
    };
    const known = cloudError.safeParse(code ?? data?.data?.code ?? data?.code);
    return { status: status ?? statusCode, code: known.success ? known.data : undefined };
}
export function failureText(error: unknown, own: Partial<Record<CloudError, string>> = {}): string {
    const { status, code } = readFailure(error);
    if (!status) return OFFLINE;
    if (code) return own[code] ?? ERRORS[code];
    return status === 401 ? 'Sign in again to continue.' : status === 429 ? ERRORS.limited : ERRORS.unavailable;
}

/** Two short halves are easier to type and to compare. */
export const inHalves = (text: string, joiner: string) =>
    text.length === 6 || text.length === 8 ? text.slice(0, text.length / 2) + joiner + text.slice(text.length / 2) : text;

/** When a trial connection ends by itself. */
export const endsAt = (at: number) =>
    new Intl.DateTimeFormat(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit' }).format(at);

const SECOND = 1000;
/** Nothing is said about waiting before this. */
export const PATIENCE_MS = 60 * SECOND;
/** In the order a turn goes through them. */
const STEPS: CloudTurn['state'][] = ['queued', 'fetched', 'stopped', 'replied'];
/** The answered test of the connection: it opens every chat, and says nothing to a person. */
const isTest = (turn: CloudTurn | undefined) => !!turn?.reply && /^\d{6}$/.test(turn.text);
/** What there is to read. */
export const spokenTurns = ({ turns, older }: CloudChat) => !older && isTest(turns[0]) ? turns.slice(1) : turns;
export const isWaiting = (turn: CloudTurn) => turn.state === 'queued' || turn.state === 'fetched';
/** How much too long a message is, in the bytes the server counts. */
export const excessBytes = (text: string) => Math.max(0, new TextEncoder().encode(text).length - CLOUD_TEXT_BYTES);

export function createCloudAgents(options: CloudAgentsOptions) {
    const state = reactive({
        providers: [] as CloudAgentsState['providers'],
        agents: [] as CloudAgent[],
        unavailable: undefined as CloudAgentsState['unavailable'],
        /** The server has answered in this account and workspace. */
        loaded: false,
        error: '',
        chats: {} as Record<string, CloudChat>,
        /** Codes shown in this tab, until they are used or run out. */
        invitations: {} as Record<string, CloudInvitation>,
    });
    let epoch = 0;
    let calls = new AbortController();
    const returned: Record<string, CloudOutgoing | undefined> = {};
    const reading: Record<string, Promise<boolean> | undefined> = {};
    let listing: Promise<boolean> | undefined;

    const call = (method: CloudMethod, path = '', body?: unknown) => options.request(method, path, body, calls.signal);
    const at = (id: string, rest = '') => `/${encodeURIComponent(id)}${rest}`;
    const agent = (id: string) => state.agents.find(a => a.id === id);

    // ---- What this browser remembers: a draft, an unconfirmed message, and what was read.
    const draftKey = (id: string) => `or3:cloud-chat:${options.scope()}:${id}`;
    const codeKey = (id: string) => `or3:cloud-code:${options.scope()}:${id}`;
    function readStored<T>(store: CloudAgentsOptions['drafts'], key: string): Partial<T> {
        try {
            return JSON.parse(store?.getItem(key) ?? '{}') as Partial<T>;
        } catch {
            return {};
        }
    }
    function writeStored(store: CloudAgentsOptions['drafts'], key: string, value: unknown) {
        try {
            if (value === undefined) store?.removeItem(key);
            else store?.setItem(key, JSON.stringify(value));
        } catch { /* Full or blocked storage. It is still in memory. */ }
    }
    function remember(id: string) {
        const { draft, outgoing, seen } = chat(id);
        // Keep file contents out of localStorage. A receipt can still be recovered after reload.
        const receipt = (item?: CloudOutgoing) => item && { ...item, files: undefined };
        writeStored(options.drafts, draftKey(id), {
            draft, outgoing: receipt(outgoing), seen, returned: receipt(returned[id]),
        } satisfies Saved);
    }

    function chat(id: string): CloudChat {
        if (!state.chats[id]) {
            const saved = readStored<Saved>(options.drafts, draftKey(id));
            returned[id] = saved.returned;
            state.chats[id] = {
                turns: [], loaded: false, loading: false, loadingOlder: false, error: '', sendError: '',
                checking: false, stopping: false, seen: saved.seen ?? 0, draft: saved.draft ?? '', files: [],
                // The tab closed while it was on its way, so nobody knows yet.
                outgoing: saved.outgoing && { ...saved.outgoing, unsure: true },
            };
        }
        return state.chats[id]!;
    }

    /** Sign-out or a switch: nothing of the last account stays on the screen. Its drafts wait for its owner. */
    function reset() {
        epoch++;
        calls.abort();
        calls = new AbortController();
        listing = undefined;
        for (const id of Object.keys(reading)) delete reading[id];
        for (const id of Object.keys(returned)) delete returned[id];
        Object.assign(state, { providers: [], agents: [], unavailable: undefined, loaded: false, error: '', chats: {}, invitations: {} });
    }

    // ---- Agents
    function put(next: CloudAgent) {
        const index = state.agents.findIndex(a => a.id === next.id);
        if (index < 0) state.agents.push(next);
        else state.agents[index] = next;
        if (next.status !== 'pending') dropInvitation(next.id);
    }
    function dropInvitation(id: string) {
        delete state.invitations[id];
        writeStored(options.codes, codeKey(id), undefined);
    }

    /** Reads who is connected. Answers whether it worked. */
    function load(): Promise<boolean> {
        if (!options.scope()) return Promise.resolve(false);
        const started = epoch;
        return (listing ??= (async () => {
            try {
                const next = cloudAgentsState.parse(await call('GET'));
                if (started !== epoch) return false;
                // By age, so nobody ever changes places.
                const agents = next.agents.toSorted((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
                for (const { id, status, inviteExpiresAt = 0 } of agents) {
                    if (status !== 'pending' || inviteExpiresAt <= Date.now()) dropInvitation(id);
                    else if (!state.invitations[id]) {
                        const kept = cloudInvitation.safeParse(readStored(options.codes, codeKey(id)));
                        if (kept.success) state.invitations[id] = kept.data;
                    }
                }
                Object.assign(state, { providers: next.providers, agents, unavailable: next.unavailable, loaded: true, error: '' });
                return true;
            } catch (error) {
                if (started === epoch) state.error = failureText(error);
                return false;
            } finally {
                if (started === epoch) listing = undefined;
            }
        })());
    }

    /** One change to an agent. The server answers with how it is now. */
    async function change(work: () => Promise<unknown>, own?: Partial<Record<CloudError, string>>): Promise<CloudResult> {
        const started = epoch;
        try {
            const next = cloudAgent.parse(await work());
            if (started === epoch) put(next);
            return { ok: true };
        } catch (error) {
            if (started === epoch) void load();
            return { ok: false, error: failureText(error, own) };
        }
    }

    async function invite(provider: CloudProvider, name: string): Promise<CloudResult & { id?: string }> {
        const started = epoch;
        try {
            const invitation = cloudInvitation.parse(await call('POST', '', { provider, name: name.trim() }));
            if (started !== epoch) return { ok: false, error: '' };
            const { id } = invitation.agent;
            put(invitation.agent);
            state.invitations[id] = invitation;
            writeStored(options.codes, codeKey(id), invitation);
            return { ok: true, id };
        } catch (error) {
            return { ok: false, error: failureText(error) };
        }
    }

    /** The code ran out, or it was shown in another browser: the unused invitation makes way for a new one. */
    async function inviteAgain(id: string): Promise<CloudResult & { id?: string }> {
        const old = agent(id);
        if (!old) return { ok: false, error: ERRORS.missing };
        const { provider, name } = old;
        const next = await invite(provider, name);
        // Only once the new one is there, so a failure leaves something to come back to.
        if (next.ok) await forget(id);
        return next;
    }

    /** Takes an agent that was never used away for good. */
    async function forget(id: string): Promise<CloudResult> {
        const gone = await disconnect(id);
        return gone.ok ? deleteHistory(id) : gone;
    }

    const confirm = (id: string, challenge: string) => change(() => call('POST', at(id, '/confirm'), { challenge }));
    const setRoutine = (id: string, url: string, key: string) =>
        change(() => call('PUT', at(id, '/routine'), { url: url.trim(), key: key.trim() }), {
            invalid: 'Grok’s address or key doesn’t look right. Copy both again.',
            denied: 'That address isn’t one OR3 can call. Copy it from the routine again.',
        });
    const disconnect = (id: string) => change(() => call('DELETE', at(id)));

    async function deleteHistory(id: string): Promise<CloudResult> {
        const started = epoch;
        try {
            await call('DELETE', at(id, '/history'));
        } catch (error) {
            if (readFailure(error).code !== 'missing') return { ok: false, error: failureText(error) };
        }
        if (started !== epoch) return { ok: true };
        writeStored(options.drafts, draftKey(id), undefined);
        delete state.chats[id];
        delete returned[id];
        await load();
        return { ok: true };
    }

    // ---- One chat
    /** Two reads can cross, so a turn never goes back a step. */
    function merge(current: CloudChat, turns: CloudTurn[]) {
        const known = new Map(current.turns.map(turn => [turn.requestId, turn]));
        for (const turn of turns) {
            const old = known.get(turn.requestId);
            if (!old || (STEPS.indexOf(turn.state) >= STEPS.indexOf(old.state) && (turn.reply || !old.reply)))
                known.set(turn.requestId, turn);
            if (current.outgoing?.clientId === turn.clientId) current.outgoing = undefined;
        }
        current.turns = [...known.values()].sort((a, b) => a.order - b.order);
    }

    async function readChat(id: string): Promise<boolean> {
        const started = epoch;
        const current = chat(id);
        current.loading = true;
        try {
            for (let more = true; more;) {
                const after = current.cursor;
                const page = cloudTurnsPage.parse(await call('GET', at(id, `/turns${after ? `?after=${encodeURIComponent(after)}` : ''}`)));
                if (started !== epoch) return false;
                if (page.reset && after) {
                    current.cursor = undefined;
                    current.turns = [];
                    continue;
                }
                merge(current, page.turns);
                if (!after) current.older = page.older;
                current.cursor = page.cursor;
                // A page that doesn't move on would be asked for again forever.
                more = page.more && page.cursor !== after;
            }
            if (!current.loaded && !current.seen) current.seen = lastReplyAt(current);
            current.loaded = true;
            current.error = '';
            remember(id);
            return true;
        } catch (error) {
            if (started === epoch) current.error = failureText(error);
            return false;
        } finally {
            current.loading = false;
        }
    }
    /** What changed since the last look. Never sends anything. */
    const refresh = (id: string): Promise<boolean> => (reading[id] ??= readChat(id).finally(() => { delete reading[id]; }));

    async function loadOlder(id: string) {
        const started = epoch;
        const current = chat(id);
        if (!current.older || current.loadingOlder) return;
        current.loadingOlder = true;
        try {
            const page = cloudTurnsPage.parse(await call('GET', at(id, `/turns?before=${encodeURIComponent(current.older)}`)));
            if (started !== epoch) return;
            merge(current, page.turns);
            current.older = page.older;
            current.error = '';
        } catch (error) {
            if (started === epoch) current.error = failureText(error);
        } finally {
            current.loadingOlder = false;
        }
    }

    const waitingTurn = (id: string) => state.chats[id]?.turns.findLast(isWaiting);
    const lastReplyAt = (current: CloudChat) => current.turns.reduce((last, { reply }) => Math.max(last, reply?.at ?? 0), 0);
    const unread = (id: string) => {
        const current = state.chats[id];
        return !!current?.loaded && lastReplyAt(current) > current.seen;
    };
    function markSeen(id: string) {
        const current = chat(id);
        const last = lastReplyAt(current);
        if (last <= current.seen) return;
        current.seen = last;
        remember(id);
    }

    async function loadFile(id: string, client: string, index: string) {
        const started = epoch;
        const pending = state.chats[id]?.outgoing;
        const file = pending?.clientId === client ? pending.files?.[Number(index)] : undefined;
        if (file) return file;
        const result = await call('GET', at(id, `/turns/${encodeURIComponent(client)}?attachment=${encodeURIComponent(index)}`));
        if (started !== epoch) throw Error('Workspace changed');
        return attachment.parse(result);
    }

    function setDraft(id: string, text: string) {
        const current = chat(id);
        if (text !== current.draft) current.sendError = '';
        current.draft = text;
        remember(id);
    }

    /** Back in the box, before whatever was written since. */
    function giveBack(id: string, error: string) {
        const current = chat(id);
        const sent = current.outgoing;
        if (!sent) return;
        returned[id] = sent;
        current.outgoing = undefined;
        current.draft = current.draft.trim() ? `${sent.text}\n\n${current.draft}` : sent.text;
        if (sent.files) current.files = [...sent.files, ...current.files];
        current.sendError = sent.hadFiles && !sent.files ? 'Your message wasn’t sent. Attach the files again.' : error;
        remember(id);
    }

    async function send(id: string): Promise<boolean> {
        const current = chat(id);
        const files = current.files.length ? current.files.map(file => ({ ...file })) : undefined;
        const text = current.draft.trim() ? current.draft : '';
        if (current.outgoing || waitingTurn(id) || (!isCloudText(text) && !(files && !text))) return false;
        if (files && !attachments.safeParse(files).success) {
            current.sendError = 'Remove a file or send the attachments separately.';
            return false;
        }
        if (navigator.onLine === false) {
            current.sendError = 'You’re offline. Your message is still here.';
            return false;
        }
        const before = returned[id];
        const same = before && before.text === text && !!before.hadFiles === !!files &&
            JSON.stringify(before.files) === JSON.stringify(files);
        const outgoing: CloudOutgoing = {
            clientId: same ? before.clientId : options.newId(), text, at: Date.now(),
            ...(files && { files, hadFiles: true }),
        };
        returned[id] = undefined;
        Object.assign(current, { outgoing, draft: '', files: [], sendError: '' });
        // Saved before it leaves, so a closed tab can still find out what became of it.
        remember(id);
        const started = epoch;
        try {
            const turn = cloudTurn.parse(await call('POST', at(id, '/turns'), { clientId: outgoing.clientId, text, ...(files && { attachments: files }) }));
            if (started !== epoch) return false;
            merge(current, [turn]);
            remember(id);
            return true;
        } catch (error) {
            if (started !== epoch) return false;
            const { status } = readFailure(error);
            if (status && status >= 400 && status < 500) {
                giveBack(id, failureText(error, { missing: 'This agent isn’t connected anymore.', denied: 'This agent isn’t connected anymore.' }));
                void refresh(id);
                void load();
                return false;
            }
            await settle(id);
            return !current.sendError && !current.outgoing;
        }
    }

    /** Asks what became of a message nobody confirmed. It is never sent again by itself. */
    async function settle(id: string): Promise<void> {
        const current = chat(id);
        const { outgoing } = current;
        if (!outgoing) return;
        const started = epoch;
        try {
            const turn = cloudTurn.parse(await call('GET', at(id, `/turns/${encodeURIComponent(outgoing.clientId)}`)));
            if (started !== epoch) return;
            merge(current, [turn]);
            remember(id);
        } catch (error) {
            if (started !== epoch || current.outgoing?.clientId !== outgoing.clientId) return;
            if (readFailure(error).code === 'missing') return giveBack(id, 'Your message wasn’t sent. It’s back in the box.');
            current.outgoing = { ...outgoing, unsure: true };
            remember(id);
        }
    }

    async function check(id: string) {
        const current = chat(id);
        if (current.checking) return;
        current.checking = true;
        await settle(id);
        await refresh(id);
        current.checking = false;
    }

    async function stopWaiting(id: string): Promise<CloudResult> {
        const current = chat(id);
        const turn = waitingTurn(id);
        if (!turn || current.stopping) return { ok: true };
        const started = epoch;
        current.stopping = true;
        try {
            const next = cloudTurn.parse(await call('POST', at(id, `/turns/${encodeURIComponent(turn.requestId)}/stop`), {}));
            if (started === epoch) merge(current, [next]);
            return { ok: true };
        } catch (error) {
            if (started === epoch) void refresh(id);
            return { ok: false, error: failureText(error) };
        } finally {
            current.stopping = false;
        }
    }

    // ---- Looking again by itself, only while somebody is looking and something is expected
    function follow(pending: () => boolean, look: () => Promise<boolean>, since: () => number) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let failures = 0;
        let ended = false;
        const plan = () => {
            clearTimeout(timer);
            if (ended || document.hidden || !pending()) return;
            const wait = Date.now() - since() < PATIENCE_MS ? 2.5 * SECOND : 10 * SECOND;
            timer = setTimeout(run, Math.min(wait * 2 ** failures, 60 * SECOND));
        };
        async function run() {
            clearTimeout(timer);
            if (ended || document.hidden) return;
            failures = await look() ? 0 : failures + 1;
            plan();
        }
        const back = () => { if (!document.hidden) void run(); else clearTimeout(timer); };
        document.addEventListener('visibilitychange', back);
        window.addEventListener('online', back);
        window.addEventListener('focus', back);
        return {
            /** Something may be expected now that wasn't before. */
            plan,
            stop() {
                ended = true;
                clearTimeout(timer);
                document.removeEventListener('visibilitychange', back);
                window.removeEventListener('online', back);
                window.removeEventListener('focus', back);
            },
        };
    }
    const followChat = (id: string) => follow(
        () => !!waitingTurn(id) || !!state.chats[id]?.outgoing?.unsure,
        async () => {
            if (state.chats[id]?.outgoing?.unsure) await settle(id);
            return refresh(id);
        },
        () => waitingTurn(id)?.createdAt ?? 0,
    );
    function followSetup(id: () => string | undefined, awaitingDot = () => false) {
        const opened = Date.now();
        return follow(() => awaitingDot() || ['pending', 'testing'].includes(agent(id() ?? '')?.status ?? ''), load, () => opened);
    }

    return {
        state, agent, chat, reset, load, invite, inviteAgain, forget, confirm, setRoutine, disconnect, deleteHistory,
        refresh, loadOlder, waitingTurn, unread, markSeen, loadFile, setDraft, send, check, stopWaiting, followChat, followSetup,
        get epoch() { return epoch; },
    };
}
export type CloudAgents = ReturnType<typeof createCloudAgents>;
