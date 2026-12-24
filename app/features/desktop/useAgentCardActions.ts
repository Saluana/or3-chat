/** What a row of agents can do, shared by the Add agent dialog and the Mac app's first screen. */
import { ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';

export function useAgentCardActions(openThread: (threadId: string) => void) {
    const session = useAgentSession();
    const busyCard = ref<string | null>(null);
    /** By card, or `optin` for a problem that isn't one agent's. */
    const errors = ref<Record<string, string>>({});

    async function connect(card: DetectedAgentCard) {
        const id = detectedCardId(card);
        if (busyCard.value) return;
        busyCard.value = id;
        delete errors.value[id];
        const result = await session.connectAgent(card);
        busyCard.value = null;
        if (!result.ok) {
            errors.value[id] = result.error;
            return;
        }
        openThread(result.threadId);
    }

    function openChat(bindingId: string) {
        const latest = session.state.threads
            .filter(thread => thread.bindingId === bindingId && !thread.archived)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (latest) openThread(latest.id);
        else void session.newSession(bindingId).then(result => {
            if (result.ok) openThread(result.threadId);
            else errors.value.optin = result.error;
        });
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

    return { busyCard, errors, connect, openChat, signIn, checkAgain };
}
