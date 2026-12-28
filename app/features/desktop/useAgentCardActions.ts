/** What a row of agents can do, shared by the Add agent dialog and the Mac app's agents page. */
import { ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { addFailure, agentListCopy, COULDNT_ADD } from '~~/shared/agents/copy';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';

/** One product's agents, open to choose which to add. */
interface AgentList {
    agentKey: string;
    /** Every ready agent starts ticked, so only the others are kept. */
    unticked: string[];
    /** On their way. Their rows stay where they are until all have answered. */
    adding: string[];
    added: string[];
    /** Set once some couldn't be added: only those are left to try again. */
    failed?: string[];
}

/** Each one starts a program or asks a gateway, so a long list goes a few at a time. */
const AT_ONCE = 4;

export function useAgentCardActions(openThread: (threadId: string) => void, visit = () => 0) {
    const session = useAgentSession();
    const busyCard = ref<string | null>(null);
    /** By card, or `optin` for a problem that isn't one agent's. */
    const errors = ref<Record<string, string>>({});
    const list = ref<AgentList | null>(null);
    /** Read out, since the rows only change on screen. */
    const news = ref('');

    async function connect(card: DetectedAgentCard) {
        const id = detectedCardId(card);
        if (busyCard.value) return;
        busyCard.value = id;
        delete errors.value[id];
        const mine = visit();
        const result = await session.connectAgent(card);
        busyCard.value = null;
        if (!result.ok) {
            errors.value[id] = result.error;
            return;
        }
        if (mine === visit()) openThread(result.threadId);
    }

    /** Connects without going anywhere: the person pressed something else, and may be busy by now. */
    async function connectQuietly(card: DetectedAgentCard) {
        const id = detectedCardId(card);
        if (busyCard.value) return;
        busyCard.value = id;
        delete errors.value[id];
        const result = await session.addAgent(card, COULDNT_ADD);
        if (result.ok) await session.refresh();
        else errors.value[id] = addFailure(result);
        busyCard.value = null;
    }

    async function disconnect(card: DetectedAgentCard, bindingId: string) {
        const id = detectedCardId(card);
        busyCard.value = id;
        delete errors.value[id];
        const result = await session.disconnectAgent(bindingId);
        busyCard.value = null;
        if (!result.ok && result.error) errors.value[id] = result.error;
    }

    async function openChat(bindingId: string, fresh = false) {
        const latest = session.state.threads
            .filter(thread => thread.bindingId === bindingId && !thread.archived)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (!fresh && latest) return openThread(latest.id);
        if (busyCard.value) return;
        const binding = session.state.bindings.find(b => b.id === bindingId);
        if (!binding) return;
        const card = session.cardFor(binding);
        busyCard.value = card ? detectedCardId(card) : bindingId;
        delete errors.value.optin;
        const mine = visit();
        const result = await session.newSession(bindingId).finally(() => { busyCard.value = null; });
        if (!result.ok) errors.value.optin = result.error;
        else if (mine === visit()) openThread(result.threadId);
    }

    function openList(agentKey: string) {
        if (list.value?.agentKey === agentKey || list.value?.adding.length) return;
        list.value = { agentKey, unticked: [], adding: [], added: [] };
        news.value = '';
    }

    function closeList() {
        if (list.value?.adding.length) return;
        for (const id of list.value?.failed ?? []) delete errors.value[id];
        list.value = null;
    }

    function tick(ids: string[], on: boolean) {
        if (!list.value) return;
        const others = list.value.unticked.filter(id => !ids.includes(id));
        list.value.unticked = on ? others : [...others, ...ids];
    }

    /** Adds the ticked ones. What worked is kept, whatever happens to the rest. */
    async function add(cards: DetectedAgentCard[]) {
        const open = list.value;
        if (!open || open.adding.length || !cards.length) return;
        const mine = visit();
        const epoch = session.scopeEpoch;
        for (const card of cards) delete errors.value[detectedCardId(card)];
        open.adding = cards.map(detectedCardId);
        news.value = agentListCopy.adding(cards.length);
        const waiting = [...cards];
        const failed: string[] = [];
        let bindingId: string | undefined;
        async function addNext() {
            for (let card = waiting.shift(); card && epoch === session.scopeEpoch; card = waiting.shift()) {
                const id = detectedCardId(card);
                const result = await session.addAgent(card, COULDNT_ADD);
                if (result.ok) bindingId = result.bindingId;
                // Another tab was quicker.
                if (result.ok || result.code === 'duplicate_binding') open!.added.push(id);
                else {
                    errors.value[id] = addFailure(result);
                    failed.push(id);
                }
            }
        }
        await Promise.all(Array.from({ length: AT_ONCE }, addNext));
        if (epoch === session.scopeEpoch) {
            await session.refresh();
            // One agent opens its chat, like the button on a row of its own.
            if (mine === visit() && bindingId && cards.length === 1 && !open.failed) await openChat(bindingId);
        }
        const left = epoch === session.scopeEpoch ? failed : [];
        news.value = agentListCopy.added(cards.length - left.length, left.length);
        list.value = left.length ? { agentKey: open.agentKey, unticked: [], adding: [], added: [], failed: left } : null;
    }

    async function signIn(card: DetectedAgentCard) {
        const id = detectedCardId(card);
        delete errors.value[id];
        const result = await session.signIn(card);
        if (!result.ok && result.error) errors.value[id] = result.error;
        return result.ok;
    }

    async function checkAgain(card: DetectedAgentCard) {
        busyCard.value = detectedCardId(card);
        await session.rescan();
        busyCard.value = null;
    }

    return { busyCard, errors, list, news, connect, connectQuietly, disconnect, openChat, openList, closeList, tick, add, signIn, checkAgain };
}
