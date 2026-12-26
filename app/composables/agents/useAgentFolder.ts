import { computed, reactive, ref, watch, type Ref } from 'vue';
import { agentPresence } from '~/components/agents/agent-presence';
import type { AgentBinding, AgentThread } from '~~/shared/agents/types';
import { agentClientKind } from './agentTransport';
import { useAgentSession } from './useAgentSession';

/** Chats with a picker open. Shared, so the empty chat and its settings agree. */
const picking = reactive(new Set<string>());

/** The folder one chat works in, and changing it before the chat starts. */
export function useAgentFolder(
    thread: () => AgentThread | undefined,
    binding: () => AgentBinding | undefined,
    error: Ref<string> = ref('')
) {
    const session = useAgentSession();
    const command = ref('');
    const threadId = computed(() => thread()?.id);
    const folder = computed(() => thread()?.workingDirectory ?? binding()?.workingDirectory);
    const name = computed(() => !folder.value ? '' : folder.value.isDefaultSafeDir ? 'OR3 folder'
        : folder.value.path.split(/[\\/]/).filter(Boolean).at(-1) ?? folder.value.path);
    /** An agent's session keeps the folder it started in. */
    const changeable = computed(() => !!threadId.value && !!folder.value && binding()?.protocol === 'acp' &&
        !thread()?.remoteSessionId && !session.state.messages[threadId.value]?.length);
    /** A linked device can't: the picker is on the computer running the agents. */
    const canChoose = computed(() => changeable.value && agentClientKind() !== 'linked' &&
        agentPresence(session.state, binding()).online);
    const choosing = computed(() => !!threadId.value && picking.has(threadId.value));
    const about = computed(() => `${folder.value?.path ?? ''} — ${changeable.value
        ? `Change opens a picker on ${binding()?.hostName}. New chats with this agent start in the same folder. Permissions stay as they are.`
        : 'A chat keeps the folder it started in. Start a new chat to use another.'}`);

    watch(threadId, () => {
        command.value = '';
        error.value = '';
    });

    async function setFolder(choice: 'choose' | 'default') {
        const id = threadId.value;
        if (!id || !canChoose.value || picking.has(id)) return;
        picking.add(id);
        command.value = '';
        error.value = '';
        const result = await session.chooseFolder(id, choice).finally(() => picking.delete(id));
        // Results for a chat the user has since left are ignored.
        if (threadId.value !== id || result.ok) return;
        error.value = result.error;
        if (result.code === 'folder_dialog_unavailable' && agentClientKind() !== 'desktop') command.value = 'or3-agent-connector folder PATH';
    }

    return { folder, name, about, changeable, canChoose, choosing, command, error, setFolder };
}
