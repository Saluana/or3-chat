<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { createReusableTemplate } from '@vueuse/core';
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
import { approvalVisible } from './approval-visibility';
import AgentApprovalCard from './AgentApprovalCard.vue';
import AgentChatSkeleton from './AgentChatSkeleton.vue';
import AgentFolderControl from './AgentFolderControl.vue';
import { agentPresence } from './agent-presence';
import AgentToolActivity from './AgentToolActivity.vue';
import AgentMessageMedia from './AgentMessageMedia.vue';
import LinkedComposerLock from './link/LinkedComposerLock.vue';
import LinkedPaneState from './link/LinkedPaneState.vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import {
    chatBottomPadding,
    DEFAULT_INPUT_HEIGHT, inputWrapperClass, innerInputContainerClass,
} from '~/components/chat/message-layout';
import AgentMessageTime from './AgentMessageTime.vue';
import ChatMessage from '~/components/chat/ChatMessage.vue';
import ReasoningAccordion from '~/components/chat/ReasoningAccordion.vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { ensureUiMessage } from '~/utils/chat/uiMessages';
import { agentName } from '~~/shared/agents/names';

defineOptions({ inheritAttrs: false });
const { $theme } = useNuxtApp();
// The themes size the composer's buttons for a phone through these classes.
const composerShell = computed(() => getComposerShell($theme.activeTheme.value));
const props = withDefaults(defineProps<{ recordId?: string | null; paneId: string; tabId?: string; focused?: boolean }>(), { focused: true });
const session = useAgentSession();
/** Set when this browser is a device linked to the computer running the agents. */
const linked = useLinkedDevice();
const { openAgentThread, started } = useAgentNavigation();
const { thread, binding, turn, working, approvals, replyable } = useAgentThreadIsolation(() => props.recordId ?? undefined);
const name = computed(() => binding.value ? agentName(binding.value) : '');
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
type TurnDetails = { requestId: string; startedAt: number; questions: ApprovalRequest[] };
type Row = { id: string; key?: string; message?: AgentMessage; request?: ApprovalRequest; details?: TurnDetails };
const [DefineActivity, TurnActivity] = createReusableTemplate<{ details: TurnDetails }>();
const messageKey = (row: Row) => row.key ?? row.id;
const boxClass = computed(() => ['chat-input agent-composer pointer-events-auto w-full max-w-[780px] mx-auto mb-1 sm:mb-2',
    composerShell.value?.dropperClass]);
const composerHeight = ref(DEFAULT_INPUT_HEIGHT);
/** What goes above the composer lines up with it, whatever width the theme gives it. */
const composerBox = computed<HTMLElement | undefined>(() => {
    const root = composer.value?.$el as Node | undefined;
    return (root instanceof Element ? root : root?.nextSibling) as HTMLElement | undefined;
});
const { width: composerWidth } = useObservedElementSize(composerBox, undefined, 'border-box');
const notices = ref<HTMLElement>();
const { height: noticesHeight } = useObservedElementSize(notices, undefined, 'border-box');
const inputHeight = computed(() => Math.round(composerHeight.value + noticesHeight.value));
const bottomPad = computed<number>((previous) => {
    if (!viewActive.value && previous !== undefined) return previous;
    const input = inputHeight.value;
    if (approvals.value.some(request => request.kind === 'approval')) return input + 20;
    const normal = chatBottomPadding(input, height.value, isMobile.value);
    // Save room for both sides of a short exchange on compact windows.
    if (!height.value) return normal;
    const gap = Math.max(20, Math.round((height.value - input - 280) / 3));
    return Math.min(normal, input + gap);
});
function onInputResize({ height }: { height: number }) {
    if (height > 0) composerHeight.value = height;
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
    const formsByRequest = new Map<string, ApprovalRequest[]>();
    for (const approval of session.state.approvals) {
        if (approval.threadId !== thread.value.id || approval.kind !== 'question' ||
            !approval.form?.length || approval.status === 'cancelled') continue;
        const list = formsByRequest.get(approval.requestId);
        if (list) list.push(approval);
        else formsByRequest.set(approval.requestId, [approval]);
    }
    if (!formsByRequest.size) return rows;
    const out: AgentMessage[] = [];
    for (const row of rows) {
        const forms = row.role === 'assistant' && row.requestId ? formsByRequest.get(row.requestId) : undefined;
        if (!forms) {
            out.push(row);
            continue;
        }
        let content = row.content;
        for (const form of forms) content = withoutQuestionEcho(content, form);
        if (content === row.content) out.push(row);
        else if (content || row.media?.length || row.incomplete || session.state.reasoning[row.requestId!]) {
            out.push({ ...row, content });
        }
    }
    return out;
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
/** A reply keeps the key it streamed under, so the saved one replaces it in place without being drawn again. */
const replyKeys = computed(() => {
    const keys = new Map<string, string>();
    const seen = new Set<string>();
    for (const { id, role, requestId } of displayMessages.value) {
        if (role !== 'assistant' || !requestId || seen.has(requestId)) continue;
        seen.add(requestId);
        keys.set(id, `stream:${requestId}`);
    }
    return keys;
});
const waitingFor = computed(() => !approvals.value.length ? undefined : name.value +
    (approvals.value.some(({ kind }) => kind === 'approval') ? ' needs your permission' : ' has a question'));
/** Keep the question and answer together. An answer sent as a message, and Stop, already speak for themselves. */
const closed = computed(() => session.state.approvals.filter(a => a.threadId === thread.value?.id && a.kind === 'question' &&
    a.status !== 'pending' && !(a.detached && a.status === 'answered') &&
    !(a.status === 'cancelled' && session.state.turns[a.requestId]?.state === 'cancelled')));
const requestRow = (request: ApprovalRequest): Row => ({ id: `${request.kind}:${request.approvalId}`, request });
/** Whatever is waiting for the owner comes last, so the newest text never pushes it out of reach. */
const rows = computed<Row[]>(() => {
    // Attach activity to the first reply, or to the prompt while a question is
    // pending or a turn ended without an assistant message.
    const owners = new Map<string, Row>();
    const keys = replyKeys.value;
    const result = displayMessages.value.map(message => {
        const row: Row = { id: message.id, key: keys.get(message.id), message };
        const { requestId } = message;
        if (!requestId) return row;
        const prior = owners.get(requestId);
        if (row.key || (!prior && message.role === 'user')) {
            row.details = { requestId, startedAt: prior?.details?.startedAt ?? message.createdAt, questions: [] };
            if (prior) delete prior.details;
            owners.set(requestId, row);
        }
        return row;
    });
    for (const question of closed.value) owners.get(question.requestId)?.details?.questions.push(question);
    for (const request of approvals.value) result.push(requestRow(request));
    return result;
});
const announcement = computed(() => {
    return waitingFor.value || (waiting.value ? progress.value || `Waiting for ${name.value}` : '');
});
/** A typed "yes" only counts for a request the owner can see. Keep tall requests on explicit buttons. */
function showRequest(approvalId: string) {
    const cardElement = container.value?.querySelector(`[data-msg-id="${CSS.escape(`approval:${approvalId}`)}"] .approval`);
    const list = container.value?.querySelector('.or3-scroll');
    if (cardElement && list) {
        if (approvalVisible(cardElement, list, inputHeight.value)) return true;
        if (cardElement.getBoundingClientRect().height > list.getBoundingClientRect().height - inputHeight.value) {
            cardElement.scrollIntoView?.({ block: 'start' });
            return false;
        }
    }
    scroller.value?.scrollToBottom?.({ smooth: false });
    return false;
}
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
    const key = replyKeys.value.get(row.id);
    const reasoning = key && row.requestId ? session.state.reasoning[row.requestId] : undefined;
    const cached = rendered.get(row);
    if (cached && cached.reasoning === reasoning && cached.message.id === (key ?? row.id)) return cached.message;
    const message = ensureUiMessage({
        id: key ?? row.id, role: row.role, text: row.content, pending: row.streaming, reasoning_text: reasoning ?? null,
    });
    if (!row.streaming) rendered.set(row, { reasoning, message });
    return message;
}
function hasActivity(requestId: string) {
    return session.state.plans[requestId]?.entries.length || session.state.activityByRequest[requestId]?.length;
}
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
/** OpenClaw has no such command. There it could only be something of the owner's own. */
const canRetry = computed(() => binding.value?.protocol !== 'channel' &&
    !!catalog.value?.commands?.some(command => command.name === 'retry'));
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

// Ready to type after starting a chat, even one that was already open. A phone's keyboard stays down.
watch([started, composer, viewActive], async () => {
    if (!started.value || started.value !== props.recordId || !composer.value || !viewActive.value) return;
    started.value = undefined;
    await nextTick();
    if (finePointer.value) composer.value?.focus();
}, { immediate: true, flush: 'post' });

const pane = Symbol(props.paneId);
const focused = () => props.focused && viewActive.value;
/** A chat with a past looks like one while it is read, not like a new one. */
const opening = ref<string>();
// A successful read always installs an array, even for an empty conversation.
const missingHistory = computed(() => {
    const chat = thread.value;
    return !!chat && !session.state.messages[chat.id] && chat.updatedAt > chat.createdAt;
});
async function openConversation(id?: string) {
    opening.value = id;
    await session.openThread(id ?? null, pane, focused);
    if (opening.value === id) opening.value = undefined;
}
watch(() => viewActive.value ? thread.value?.id : undefined, id => {
    resetArrival();
    void openConversation(id);
}, { immediate: true });
// Scope the shortcut to this pane, including in split view. Never approve
// from a shortcut or move focus directly to an Allow button.
async function reviewRequest(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.repeat || !viewActive.value ||
        !event.shiftKey || !(event.metaKey || event.ctrlKey) || event.altKey || event.code !== 'Period') return;
    const pending = approvals.value.at(-1);
    if (!pending) return;
    event.preventDefault();
    const find = () => container.value?.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(pending.kind + ':' + pending.approvalId)}"] .approval`
    );
    if (!find()) {
        scroller.value?.scrollToBottom?.({ smooth: false });
        await nextTick();
    }
    const card = find();
    if (!card || !viewActive.value) return;
    card.scrollIntoView?.({ block: 'nearest' });
    card.focus({ preventScroll: true });
}
function onVisibility() {
    if (!document.hidden && viewActive.value && thread.value) void session.openThread(thread.value.id, pane, focused);
}
watch(() => props.focused, active => {
    if (active && thread.value?.unreadCount) onVisibility();
});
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
    <main ref="container" :aria-label="name" @keydown="reviewRequest" :aria-keyshortcuts="approvals.length ? 'Meta+Shift+. Control+Shift+.' : undefined" :data-or3-agent-thread="viewActive ? thread?.id : undefined" v-bind="containerProps" class="agent-chat chat-container-root relative flex h-full min-h-0 w-full flex-col overflow-hidden [container:chat-pane/size] text-[color:var(--md-on-surface)]">
        <template v-if="thread && binding">
            <span class="sr-only" role="status" aria-atomic="true">{{ announcement }}</span>
            <DefineActivity v-slot="{ details }">
                <AgentToolActivity v-if="hasActivity(details.requestId)"
                    :steps="session.state.plans[details.requestId]?.entries"
                    :calls="session.state.activityByRequest[details.requestId] ?? []" :started-at="details.startedAt"
                    :active="working && turn?.requestId === details.requestId"
                    :awaiting-decision="approvals.some(a => a.requestId === details.requestId && !a.detached)" />
                <dl v-if="details.questions.length" class="my-3 space-y-3 text-sm">
                    <div v-for="question in details.questions" :key="question.approvalId" class="agent-answered wrap-anywhere">
                        <dt class="text-(--md-on-surface-variant)">{{ question.summary }}</dt>
                        <dd class="mt-1 whitespace-pre-wrap font-medium">{{ closedAs(question) }}</dd>
                    </div>
                </dl>
            </DefineActivity>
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
                :tail-count="retainedImageRows + approvals.length"
                :entering="enteringMessageKeys"
                class="min-h-0 flex-1"
                @prefetch-range="prefetchRange"
                @arrival-end="onMessageArrivalEnd"
            >
                <template #default="{ item: { message, request, details } }">
                    <AgentApprovalCard v-if="request" class="agent-request" :approval="request" :agent-name="name"
                        :draft="request.kind === 'question' ? session.answerDraft(request.approvalId) : undefined"
                        :busy="Boolean(session.state.deciding[request.approvalId])"
                        :error="session.state.decisionErrors[request.approvalId]"
                        :occluded-bottom="inputHeight"
                        :replyable="replyable?.approvalId === request.approvalId && !linked?.locked"
                        :elsewhere="linked?.answerElsewhere(request)"
                        @decide="(option, answers) => decide(request.approvalId, option, answers)" />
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
                            <template v-if="message.role === 'assistant' && details && (hasActivity(details.requestId) || details.questions.length)" #agent-activity>
                                <TurnActivity :details="details" />
                            </template>
                            <template v-if="message.role === 'assistant' && !message.streaming && !message.incomplete && message.createdAt" #agent-receipt>
                                <AgentMessageTime :at="message.createdAt" />
                            </template>
                            <template #agent-media>
                                <div v-if="message.media?.length" class="not-prose flex flex-wrap items-start gap-2" :class="{ 'mt-3': message.content }">
                                    <AgentMessageMedia v-for="file in message.media" :key="file.id"
                                        :thread-id="thread.id" :file="file" :compact="message.role === 'user'" />
                                </div>
                            </template>
                        </ChatMessage>
                        <div v-if="message.role === 'user' && details && (session.state.reasoning[details.requestId] || hasActivity(details.requestId) || details.questions.length)"
                            class="px-[var(--agent-chat-inset)]">
                            <ReasoningAccordion v-if="session.state.reasoning[details.requestId]" :content="session.state.reasoning[details.requestId]" />
                            <TurnActivity :details="details" />
                        </div>
                        <p v-else-if="waiting && message.id === last?.id && progress && progress !== 'Thinking' &&
                            (!message.requestId || !hasActivity(message.requestId))"
                            class="truncate px-4 pt-3 text-sm text-(--md-on-surface-variant) sm:px-7" :title="progress">{{ progress }}</p>
                        <p v-if="failure && !thread.errorCode && message.id === last?.id" role="alert" class="wrap-anywhere px-4 py-3 text-sm text-error">{{ failure }}</p>
                    </template>
                </template>
            </ChatTranscript>
            <div v-else-if="missingHistory && opening === thread.id" class="flex min-h-0 flex-1 flex-col justify-end overflow-hidden" :style="{ paddingBottom: inputHeight + 'px' }">
                <AgentChatSkeleton />
            </div>
            <div v-else class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4" :style="{ paddingBottom: inputHeight + 'px' }">
                <template v-if="missingHistory && session.state.status === 'ready'">
                    <p role="alert" class="text-sm text-error">Couldn’t load this conversation.</p>
                    <UButton color="neutral" variant="soft" @click="openConversation(thread.id)">Try again</UButton>
                </template>
                <template v-else-if="!working">
                    <p class="max-w-full truncate text-xl font-medium">Message {{ name }}</p>
                    <AgentFolderControl :thread="thread" :binding="binding" />
                </template>
            </div>
            <div v-bind="inputWrapperProps" class="chat-input-wrapper" :class="inputWrapperClass">
                <div v-bind="innerInputContainerProps" class="chat-inner-input-container relative" :class="innerInputContainerClass">
                    <ChatScrollToBottom v-if="rows.length"
                        :label="waitingFor"
                        :distance="jumpDistance" :gap="bottomPad - inputHeight"
                        @jump="scroller?.scrollToBottom?.($event)" />
                    <div v-if="thread.errorCode === 'session_resume_failed'" role="alert"
                        class="agent-notice pointer-events-auto mx-auto mb-2 flex flex-wrap items-center justify-center gap-2 text-sm">
                        <span>Couldn’t resume. The agent won’t remember earlier messages.</span>
                        <UButton :loading="startingFresh" :disabled="actionsDisabled" @click="startFresh">Start a new chat</UButton>
                    </div>
                    <div v-else class="flex w-full min-w-0 flex-col items-center">
                    <div ref="notices" class="agent-dock" :style="{ width: composerWidth ? composerWidth + 'px' : undefined }" />
                    <LinkedComposerLock :shell-class="composerShell?.shellClass" :box-class="boxClass"
                        :stoppable="working && binding.capabilities.cancellation" @stop="session.cancelTurn(thread.id)">
                        <div :class="composerShell?.shellClass ?? 'contents'">
                            <ChatInputDropper ref="composer" :key="thread.id" :thread-id="thread.id" :pane-id="paneId" :tab-id="tabId"
                                :streaming="working" :notices-target="notices" :show-request="showRequest"
                                :class="boxClass"
                                :container-width="composerShell?.compactWidth ? 1 : width"
                                @resize="onInputResize"
                                @agent-thread-created="openAgentThread($event.threadId)" />
                        </div>
                    </LinkedComposerLock>
                    </div>
                </div>
            </div>
        </template>
        <LinkedPaneState v-else-if="linked" />
        <p v-else class="or3-loading-delay m-auto px-4 text-center text-sm text-(--md-on-surface-variant)" role="status">
            {{ session.state.status === 'connecting' ? 'Loading conversation…' : 'Open Agents in the sidebar to reconnect.' }}
        </p>
    </main>
</template>

<style scoped>
.agent-composer :deep(.chat-input-editor) {
    padding: 0.375rem 0.5rem 0;
}
/* Keep requests, answers and activity aligned in split panes too. */
.agent-chat { --agent-chat-inset: clamp(0.75rem, 4cqw, 1.75rem); }
.agent-request { margin-inline: var(--agent-chat-inset); }
/* Problems and queued messages sit above the composer, which only ever holds the draft. */
.agent-dock {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    max-width: 100%;
    max-height: 45cqh;
    overflow-y: auto;
    overscroll-behavior: contain;
    pointer-events: auto;
}
.agent-dock:not(:empty) { padding-bottom: 0.5rem; }
</style>
