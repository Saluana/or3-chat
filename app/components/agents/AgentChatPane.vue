<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useNuxtApp, useToast } from '#imports';
import type { AgentAnswers, AgentMessage, ApprovalRequest } from '~~/shared/agents/types';
import { useTranscriptMarkdown } from '~/components/chat/useTranscriptMarkdown';
import ChatTranscript from '~/components/chat/ChatTranscript.vue';
import { useChatViewport, useMessageArrival } from '~/components/chat/useChatViewport';
import ChatScrollToBottom from '~/components/chat/ChatScrollToBottom.vue';
import { useObservedElementSize } from '~/composables/ui/useObservedElementSize';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { getComposerShell } from '~/theme/_shared/composer-shell';
import { isMobile } from '~/state/global';
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';
import AgentApprovalCard from './AgentApprovalCard.vue';
import AgentAvatar from './AgentAvatar.vue';
import { agentPresence } from './agent-presence';
import AgentPlan from './AgentPlan.vue';
import AgentToolActivity from './AgentToolActivity.vue';
import AgentMessageMedia from './AgentMessageMedia.vue';
import {
    chatBottomPadding,
    DEFAULT_INPUT_HEIGHT, inputWrapperClass, innerInputContainerClass,
} from '~/components/chat/message-layout';
import ChatMessage from '~/components/chat/ChatMessage.vue';
import ReasoningAccordion from '~/components/chat/ReasoningAccordion.vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { ensureUiMessage } from '~/utils/chat/uiMessages';

defineOptions({ inheritAttrs: false });
const { $theme } = useNuxtApp();
// The themes size the composer's buttons for a phone through these classes.
const composerShell = computed(() => getComposerShell($theme.activeTheme.value));
const props = defineProps<{ recordId?: string | null; paneId: string; tabId?: string }>();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const { thread, binding, turn, working, approvals } = useAgentThreadIsolation(() => props.recordId ?? undefined);
const composer = ref<InstanceType<typeof ChatInputDropper>>();
const container = ref<HTMLElement>();
const { width, height } = useObservedElementSize(container);
const viewActive = useCachedViewActivity();
const scrollContentKey = computed(() => props.recordId ?? '');
const viewport = useChatViewport({
    get threadId() { return props.recordId ?? undefined; },
    get tabId() { return props.tabId; },
}, scrollContentKey, viewActive, () => !rows.value.length);
const {
    finePointer, jumpDistance, scroller, containerProps, inputWrapperProps, innerInputContainerProps,
    captureViewState, restoreViewState,
} = viewport;
defineExpose({ captureViewState, restoreViewState });
const { enteringMessageKeys, animateMessages, resetArrival, onMessageArrivalEnd } = useMessageArrival();
type Row = { id: string; message?: AgentMessage; question?: ApprovalRequest };
const messageKey = (message: { id: string }) => message.id;
const inputHeight = ref(DEFAULT_INPUT_HEIGHT);
const bottomPad = computed<number>((previous) => {
    if (!viewActive.value && previous !== undefined) return previous;
    return chatBottomPadding(inputHeight.value, height.value, isMobile.value);
});
function onInputResize({ height }: { height: number }) {
    if (height > 0) inputHeight.value = height;
}

// Some adapters echo a native form as a Markdown list. Only hide an exact
// copy in the same turn. Keep the journal and all surrounding prose intact.
function withoutQuestionEcho(text: string, question: ApprovalRequest) {
    if (text.includes('```') || text.includes('~~~')) return text;
    for (const field of question.form ?? []) {
        if (field.noteFor || !field.options?.length) continue;
        const lines = text.split('\n');
        const start = lines.findIndex(line => line.trim() === field.label);
        if (start < 0) continue;
        let end = start + 1;
        while (lines[end]?.trim() === '') end++;
        const matches = field.options.every(option => {
            const line = lines[end++]?.trim();
            return line?.match(/^(?:[-*+] |\d+[.)] )(.+)$/)?.[1] === option.label;
        });
        if (matches && !/^(?:[-*+] |\d+[.)] )/.test(lines[end]?.trim() ?? '')) {
            lines.splice(start, end - start);
            text = lines.join('\n').trim();
        }
    }
    return text;
}
const messages = computed(() => {
    if (!thread.value) return [];
    const rows = session.state.messages[thread.value.id] ?? [];
    const forms = session.state.approvals.filter(a => a.threadId === thread.value?.id && a.kind === 'question' &&
        a.form?.length && a.status !== 'cancelled');
    if (!forms.length) return rows;
    return rows.flatMap(row => {
        if (row.role !== 'assistant') return [row];
        let content = row.content;
        for (const form of forms) {
            if (form.requestId === row.requestId) content = withoutQuestionEcho(content, form);
        }
        if (content === row.content) return [row];
        if (!content && !row.media?.length && !row.incomplete && !session.state.reasoning[row.requestId!]) return [];
        return [{ ...row, content }];
    });
});
const last = computed(() => messages.value.at(-1));
const waiting = computed(() => working.value && last.value?.role === 'user' && !approvals.value.some(a => !a.detached));
const displayMessages = computed<AgentMessage[]>(() => {
    const prompt = last.value;
    const rows = messages.value;
    if (!waiting.value || !prompt) return rows;
    // ChatMessage renders the normal chat loader for an empty pending reply.
    // Keep it out of history and reuse its row when the first delta arrives.
    return [...rows, {
        id: `stream:${turn.value?.requestId ?? prompt.threadId}`,
        requestId: turn.value?.requestId,
        threadId: prompt.threadId,
        createdAt: prompt.createdAt,
        role: 'assistant' as const,
        content: '',
        streaming: true,
    }];
});
const questions = computed(() => approvals.value.filter(approval => approval.kind === 'question'));
/** A closed question leaves one line behind. An answer sent as a message, and Stop, already speak for themselves. */
const closed = computed(() => session.state.approvals.filter(a => a.threadId === thread.value?.id && a.kind === 'question' &&
    a.status !== 'pending' && !(a.detached && a.status === 'answered') &&
    !(a.status === 'cancelled' && session.state.turns[a.requestId]?.state === 'cancelled')));
const questionRow = (question: ApprovalRequest): Row => ({ id: `question:${question.approvalId}`, question });
/** Open questions come last, so the newest text never pushes one out of reach. */
const rows = computed<Row[]>(() => {
    const list = displayMessages.value;
    const result: Row[] = [];
    list.forEach((message, index) => {
        result.push({ id: message.id, message });
        const { requestId } = message;
        if (requestId && !list.slice(index + 1).some(other => other.requestId === requestId))
            result.push(...closed.value.filter(question => question.requestId === requestId).map(questionRow));
    });
    return [...result, ...questions.value.map(questionRow)];
});
const announcement = computed(() => {
    const name = binding.value?.displayName;
    if (approvals.value.some(approval => approval.kind === 'approval')) return `${name} needs your permission`;
    if (questions.value.length) return `${name} has a question`;
    return waiting.value ? progress.value || `Waiting for ${name}` : '';
});
async function decide(id: string, option: string, answers?: AgentAnswers) {
    const result = await session.decide(id, option, answers);
    if (!result.ok && result.error && !session.state.decisionErrors[id]) toast.add({ title: result.error, color: 'warning' });
    await nextTick();
    // The pressed button is gone. Keep a keyboard user in the chat, but don't open a phone's keyboard.
    if (result.ok && finePointer.value && document.activeElement === document.body) composer.value?.focus();
}
// Durable messages are immutable. Keep their props stable while the
// streaming row changes, without retaining discarded threads.
const rendered = new WeakMap<AgentMessage, { reasoning?: string; message: ReturnType<typeof ensureUiMessage> }>();
function toUi(row: AgentMessage) {
    const reasoning = row.role === 'assistant' && row.requestId ? session.state.reasoning[row.requestId] : undefined;
    const cached = rendered.get(row);
    if (cached && cached.reasoning === reasoning) return cached.message;
    const message = ensureUiMessage({
        id: row.id, role: row.role, text: row.content, pending: row.streaming, reasoning_text: reasoning ?? null,
    });
    if (!row.streaming) rendered.set(row, { reasoning, message });
    return message;
}
/** Thinking from a request that ended without a reply still has a place to be read. */
const strayReasoning = (row: AgentMessage) => row.role === 'user' && row.requestId && turn.value?.requestId !== row.requestId &&
    !messages.value.some(m => m.role === 'assistant' && m.requestId === row.requestId)
    ? session.state.reasoning[row.requestId] : undefined;
const prefetchRange = useTranscriptMarkdown({
    messages: displayMessages, toUi, scrollContentKey, viewActive, viewport,
    theme: $theme.current, paused: working,
});

// Keep a short image thread mounted on touch so scrolling back doesn't
// repeatedly fetch and decrypt the same attachments.
const retainedImageRows = computed(() => {
    const rows = displayMessages.value;
    if (finePointer.value || rows.length > 12) return 0;
    let images = 0;
    for (const row of rows) {
        for (const file of row.media ?? []) {
            if (file.mimeType.startsWith('video/') || file.mimeType.startsWith('audio/')) return 0;
            if (file.mimeType.startsWith('image/') && ++images > 6) return 0;
        }
    }
    return images ? rows.length : 0;
});
const catalog = computed(() => session.state.modelCatalogs[scrollContentKey.value]);
const canRetry = computed(() => catalog.value?.commands?.some(command => command.name === 'retry') ?? false);
const presence = computed(() => agentPresence(session.state, binding.value));
const actionsDisabled = computed(() => !viewActive.value || !!turn.value || !presence.value.online ||
    !!session.state.modelBusy[scrollContentKey.value]);
const toast = useToast();
async function fork() {
    const source = thread.value?.id;
    if (!source || actionsDisabled.value) return;
    const result = await session.forkThread(source);
    if (!viewActive.value || thread.value?.id !== source) return;
    if (result.ok) await openAgentThread(result.threadId);
    else if (result.error) toast.add({ title: result.error, color: 'warning' });
}

const startingFresh = ref(false);
async function startFresh() {
    const id = props.recordId;
    if (!id || startingFresh.value) return;
    startingFresh.value = true;
    const result = await session.freshSession(id);
    startingFresh.value = false;
    if (!viewActive.value || props.recordId !== id) return;
    if (result.ok) await openAgentThread(result.threadId);
    else if (result.error) toast.add({ title: result.error, color: 'warning' });
}

const progress = computed(() => thread.value && session.state.progress[thread.value.id]?.trim());
const failure = computed(() => {
    // A message added to a running reply has no request of its own.
    const message = last.value?.role === 'user' ? messages.value.findLast(m => m.requestId) : undefined;
    if (!message?.requestId || message.role !== 'user' || binding.value?.status !== 'connected') return '';
    const turn = session.state.turns[message.requestId];
    if (turn?.state !== 'failed') return '';
    return turn.reason || 'The agent couldn’t complete this request.';
});

function closedAs({ approvalId, status, selectedOptionId, options, form }: ApprovalRequest) {
    if (status === 'denied') return 'Skipped';
    if (status === 'expired') return 'Expired';
    if (status !== 'answered') return 'Withdrawn';
    return session.state.answers[approvalId] || (!form && options.find(option => option.id === selectedOptionId)?.label) || 'Answered';
}

const pane = Symbol(props.paneId);
watch(() => viewActive.value ? thread.value?.id : undefined, id => {
    resetArrival();
    void session.openThread(id ?? null, pane);
}, { immediate: true });
function onVisibility() {
    if (!document.hidden && viewActive.value && thread.value) void session.openThread(thread.value.id, pane);
}
onMounted(() => document.addEventListener('visibilitychange', onVisibility));
onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibility);
    void session.openThread(null, pane);
});
// Follow a new local send immediately. Incoming updates, including the
// connector's echo of this prompt, must respect the reader's scroll position.
watch(() => last.value?.id, (id, previous) => {
    if (id?.startsWith('local:') && !previous?.startsWith('local:')) {
        animateMessages([id]);
        scroller.value?.scrollToBottom?.({ smooth: false });
    }
}, { flush: 'post' });
</script>

<template>
    <main ref="container" v-bind="containerProps" class="chat-container-root relative flex h-full min-h-0 w-full flex-col overflow-hidden [container:chat-pane/size] text-[color:var(--md-on-surface)]">
        <template v-if="thread && binding">
            <header class="flex justify-center px-4 py-2.5">
                <div class="agent-name">
                    <AgentAvatar :agent-key="binding.agentKey" size="sm" :sleeping="!presence.online" />
                    <span class="truncate">{{ binding.displayName }}</span>
                    <span v-if="waiting && progress && progress !== 'Thinking'"
                        class="max-w-[40cqw] truncate text-xs font-normal text-(--md-on-surface-variant)"
                        :title="progress">{{ progress }}</span>
                    <span class="sr-only" role="status" aria-atomic="true">
                        {{ announcement }}
                    </span>
                </div>
            </header>
            <!-- Connector echoes and replay can replace keys inside the list. -->
            <ChatTranscript
                v-if="rows.length"
                :viewport="viewport"
                :items="rows"
                :item-key="messageKey"
                :content-key="thread.id"
                mutation-mode="arbitrary"
                :padding-bottom="bottomPad"
                :input-height="inputHeight"
                :tail-count="retainedImageRows + questions.length"
                :entering="enteringMessageKeys"
                class="min-h-0 flex-1"
                @prefetch-range="prefetchRange"
                @arrival-end="onMessageArrivalEnd"
            >
                <template #default="{ item: { message, question } }">
                    <p v-if="question && question.status !== 'pending'" class="agent-answered">
                        <span class="truncate">{{ question.summary }}</span>
                        <span class="shrink-0">{{ closedAs(question) }}</span>
                    </p>
                    <AgentApprovalCard v-else-if="question" class="agent-question" :approval="question" :agent-name="binding.displayName"
                        :draft="session.answerDraft(question.approvalId)"
                        :busy="Boolean(session.state.deciding[question.approvalId])"
                        :error="session.state.decisionErrors[question.approvalId]"
                        @decide="(option, answers) => decide(question.approvalId, option, answers)" />
                    <template v-if="message">
                        <ChatMessage agent
                            :agent-attachment-names="message.media?.length ? undefined : message.attachmentNames"
                            :message="toUi(message)"
                            :can-retry="message === last && message.role === 'assistant' && canRetry"
                            :can-fork="message === last && !!catalog?.canFork"
                            :retry-disabled="actionsDisabled"
                            @retry="composer?.reviewAgentRetry()"
                            @fork="fork"
                            @reuse-text="composer?.reuseAgentText($event)">
                            <template #agent-media>
                                <div v-if="message.media?.length" class="not-prose flex flex-wrap gap-3" :class="{ 'mt-3': message.content }">
                                    <AgentMessageMedia v-for="file in message.media" :key="file.id"
                                        :thread-id="thread.id" :file="file" :compact="message.role === 'user'" />
                                </div>
                            </template>
                        </ChatMessage>
                        <AgentPlan
                            v-if="message.role === 'user' && message.requestId && session.state.plans[message.requestId]?.entries.length"
                            :steps="session.state.plans[message.requestId]!.entries"
                            :active="working && turn?.requestId === message.requestId" />
                        <AgentToolActivity
                            v-if="message.role === 'user' && message.requestId && session.state.activityByRequest[message.requestId]?.length"
                            :calls="session.state.activityByRequest[message.requestId]!"
                            :active="working && turn?.requestId === message.requestId"
                            :awaiting-decision="approvals.some(a => a.requestId === message.requestId && !a.detached)" />
                        <ReasoningAccordion v-if="strayReasoning(message)" class="px-4" :content="strayReasoning(message)" />
                        <p v-if="failure && !thread.errorCode && message.id === last?.id" role="alert" class="px-4 py-3 text-sm text-error">{{ failure }}</p>
                    </template>
                </template>
            </ChatTranscript>
            <div v-else class="flex min-h-0 flex-1 items-center justify-center" :style="{ paddingBottom: inputHeight + 'px' }">
                <p v-if="!working" class="text-xl font-medium">Message {{ binding.displayName }}</p>
            </div>
            <div v-bind="inputWrapperProps" class="chat-input-wrapper" :class="inputWrapperClass">
                <div v-bind="innerInputContainerProps" class="chat-inner-input-container relative" :class="innerInputContainerClass">
                    <ChatScrollToBottom v-if="rows.length"
                        :label="questions.length ? `${binding.displayName} has a question` : undefined"
                        :distance="jumpDistance" :gap="bottomPad - inputHeight"
                        @jump="scroller?.scrollToBottom?.($event)" />
                    <div v-if="thread.errorCode === 'session_resume_failed'" role="alert"
                        class="pointer-events-auto mx-auto mb-2 flex flex-wrap items-center justify-center gap-2 bg-default p-3 text-sm">
                        <span>Couldn’t resume. The agent won’t remember earlier messages.</span>
                        <UButton :loading="startingFresh" :disabled="actionsDisabled" @click="startFresh">Start fresh session</UButton>
                    </div>
                    <div v-else :class="composerShell?.shellClass ?? 'contents'">
                        <ChatInputDropper ref="composer" :key="thread.id" :thread-id="thread.id" :pane-id="paneId" :tab-id="tabId"
                            :streaming="working"
                            :class="['chat-input agent-composer pointer-events-auto w-full max-w-[780px] mx-auto mb-1 sm:mb-2', composerShell?.dropperClass]"
                            :container-width="composerShell?.compactWidth ? 1 : width"
                            @resize="onInputResize"
                            @agent-thread-created="openAgentThread($event.threadId)" />
                    </div>
                </div>
            </div>
        </template>
        <p v-else class="m-auto text-sm" role="status">
            {{ session.state.status === 'connecting' ? 'Loading conversation…' : 'Open Agents in the sidebar to reconnect.' }}
        </p>
    </main>
</template>

<style scoped>
.agent-composer :deep(.chat-input-editor) {
    padding: 0.375rem 0.5rem 0;
}
/* In line with the messages around it. */
.agent-question { margin-inline: 0.25rem; }
.agent-answered { display: flex; gap: 0.5rem; padding-inline: 1rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
@media (min-width: 640px) { .agent-answered { padding-inline: 1.625rem; } }
.agent-answered > :last-child { max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.agent-name {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 100%;
    min-height: 34px;
    padding: 4px 13px 4px 8px;
    border: 1px solid color-mix(in srgb, var(--md-on-surface) 9%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--md-surface) 80%, transparent);
    box-shadow: 0 2px 6px rgb(0 0 0 / 4%);
    font-size: 14px;
    font-weight: 500;
}
</style>
