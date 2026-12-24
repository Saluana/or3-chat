/**
 * Whether a relay really works, tried from this browser. OR3 never connects to an address someone typed.
 * The browser joins the relay under a made-up ID, and the relay then has to ask OR3 about it.
 */
import type { AgentRelayView } from '~~/shared/agents/types';

export type RelayCheck =
    | { ok: true; relay: AgentRelayView }
    /** `blocked`: the page isn't allowed to reach it yet. A reload gets a new content policy. */
    | { ok: false; reason: 'name' | 'silent' | 'blocked' | 'secret' | 'no_way_back' | 'late' };
type Heard = 'asked' | 'wrong_secret' | 'nothing' | 'ended' | 'old_relay';

export interface RelayCheckParts {
    /** A made-up ID, and a try to reach a computer that doesn't exist with it. */
    dial(): Promise<{ id: string; connect(relay: string): Promise<unknown> }>;
    post<T>(body: Record<string, unknown>): Promise<T>;
    wait(ms: number): Promise<unknown>;
}
const parts: RelayCheckParts = {
    async dial() {
        const wasm = await import('../../../packages/agent-link/iroh-web/dist/iroh.js');
        await wasm.default();
        const me = new wasm.Identity();
        const nobody = new wasm.Identity();
        return { id: me.id, connect: relay => wasm.IrohPipe.connect(me, nobody.id, relay) };
    },
    post: <T>(body: Record<string, unknown>) => $fetch<T>('/api/admin/agents-relay', { method: 'POST', headers: { 'x-or3-admin-intent': 'admin' }, body }),
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** Whether anything answers there with a certificate this browser trusts. */
export async function relayAnswers(url: string): Promise<'yes' | 'no' | 'blocked'> {
    let blocked = false;
    const isBlocked = () => blocked;
    const { host } = new URL(url);
    const seen = ({ blockedURI }: SecurityPolicyViolationEvent) => {
        try {
            blocked ||= new URL(blockedURI).host === host;
        } catch { /* `inline` and the like. */ }
    };
    document.addEventListener('securitypolicyviolation', seen);
    try {
        await fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(10_000) });
        return 'yes';
    } catch {
        // The browser says so a moment after the refusal.
        await new Promise(resolve => setTimeout(resolve, 50));
        return isBlocked() ? 'blocked' : 'no';
    } finally {
        document.removeEventListener('securitypolicyviolation', seen);
    }
}

/** `active` looks at the relay in use and changes nothing. Otherwise the one being set up is turned on when it passes. */
export async function checkRelay({ active }: { active?: true } = {}, answers = relayAnswers, { dial, post, wait } = parts): Promise<RelayCheck> {
    const { id, connect } = await dial();
    const { url, found } = await post<{ url: string; found: boolean }>({ action: 'check', id, ...(active && { active }) });
    const answer = await answers(url);
    if (answer === 'blocked') return { ok: false, reason: 'blocked' };
    if (answer === 'no') return { ok: false, reason: found ? 'silent' : 'name' };
    // Nobody is there, so this never opens. Only the relay's question to OR3 counts.
    void connect(url).catch(() => {});
    let heard: Heard = 'nothing';
    for (let tries = 0; tries < 15; tries++) {
        await wait(1_000);
        const said = await post<{ heard: Heard; relay: AgentRelayView }>({ action: 'checked', id });
        // While another one is being set up, the relay in use is the old one.
        if (said.heard === 'asked' || (active && said.heard === 'old_relay')) return { ok: true, relay: said.relay };
        heard = said.heard;
        if (heard !== 'nothing') break;
    }
    return { ok: false, reason: heard === 'ended' ? 'late' : heard === 'nothing' ? 'no_way_back' : 'secret' };
}
