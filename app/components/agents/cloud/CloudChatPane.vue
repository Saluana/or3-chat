<script setup lang="ts">
/** One private chat with a cloud agent, in the same view as the other agent chats. */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance, type Ref } from 'vue';
import { useNuxtApp } from '#imports';
import AgentMessageMedia from '~/components/agents/AgentMessageMedia.vue';
import { attachmentBlob } from '~/composables/agents/cloud/attachments';
import type { AgentMedia } from '~~/packages/agent-connector/src/contracts';
import { fileSize } from '~~/shared/mcp/attachments';
import AgentChatSkeleton from '~/components/agents/AgentChatSkeleton.vue';
import AgentMessageTime from '../AgentMessageTime.vue';
import ChatMessage from '~/components/chat/ChatMessage.vue';
import ChatScrollToBottom from '~/components/chat/ChatScrollToBottom.vue';
import ChatTranscript from '~/components/chat/ChatTranscript.vue';
import { chatBottomPadding, DEFAULT_INPUT_HEIGHT, innerInputContainerClass, inputWrapperClass } from '~/components/chat/message-layout';
import { useChatViewport, useMessageArrival } from '~/components/chat/useChatViewport';
import { useTranscriptMarkdown } from '~/components/chat/useTranscriptMarkdown';
import { backupOnly } from '~/composables/agents/cloud/museDelivery';
import { CHECK_INBOX, deliveryOffline, excessBytes, isWaiting, PATIENCE_MS, spokenTurns } from '~/composables/agents/cloud/cloudAgents';
import { startWriting, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useObservedElementSize } from '~/composables/ui/useObservedElementSize';
import { isMobile } from '~/state/global';
import { getComposerShell } from '~/theme/_shared/composer-shell';
import { ensureUiMessage } from '~/utils/chat/uiMessages';
import { TOOL_RUNNING_MS } from '~~/shared/mcp/agent-tools';
import type { CloudTurn } from '~~/shared/mcp/cloud-agents';
import CloudAgentDialog from './CloudAgentDialog.vue';
import CloudCopyField from './CloudCopyField.vue';
import CloudToolReview from './CloudToolReview.vue';
import CloudComposer from './CloudComposer.vue';
import CloudNotice, { type CloudNoticeAction } from './CloudNotice.vue';

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{ recordId?: string | null; paneId: string; tabId?: string; focused?: boolean }>(), { focused: true });
const { $theme } = useNuxtApp();
const composerShell = computed(() => getComposerShell($theme.activeTheme.value));
const cloud = useCloudAgents();
const id = computed(() => props.recordId ?? '');
const agent = computed(() => cloud.agent(id.value));
const name = computed(() => agent.value?.name ?? 'Your agent');
const chat = computed(() => agent.value ? cloud.chat(id.value) : undefined);
const active = computed(() => agent.value?.status === 'active');
const ended = computed(() => agent.value?.status === 'revoked');
const waiting = computed(() => agent.value ? cloud.waitingTurn(id.value) : undefined);

// ---- The transcript
interface Line {
    id: string; clientId: string; role: 'user' | 'assistant'; text: string;
    sentAt?: number; readAt?: number; receivedAt?: number; attachments?: AgentMedia[];
}
interface Row { id: string; line?: Line; note?: string; waiting?: boolean; older?: boolean }
const LATE = 'This answer came after you stopped waiting.';
function progress(turn: CloudTurn) {
    if (turn.tools?.some(call => call.state === 'pending' && call.mode === 'ask')) return 'Waiting for your approval';
    if (turn.state === 'fetched') return `${name.value} is replying…`;
    const current = agent.value;
    if (current && backupOnly(current)) return 'Queued for the next backup check';
    if (current && (deliveryOffline(current) || current.delivery.kind === 'manual')) return `Queued for ${name.value}`;
    return `Waiting for ${name.value}`;
}
function turnRows(turn: CloudTurn): Row[] {
    const { requestId, clientId, text, state, reply } = turn;
    // Keyed by the ID it was sent under, so confirming a message doesn't draw it again.
    const rows: Row[] = [{ id: clientId, line: { id: clientId, clientId, role: 'user', text, sentAt: turn.createdAt, readAt: turn.readAt, attachments: turn.attachments } }];
    const answer = `answer:${requestId}`;
    if (reply) rows.push({ id: answer, line: { id: answer, clientId, attachments: reply.attachments, role: 'assistant', text: reply.text, receivedAt: reply.at } });
    else if (isWaiting(turn) && !turn.tools?.some(t => t.state === 'pending' && t.mode === 'ask')) rows.push({ id: answer, note: progress(turn), waiting: true });
    if (reply?.late) rows.push({ id: `note:${requestId}`, note: LATE });
    else if (state === 'stopped' && !reply)
        rows.push({ id: `note:${requestId}`, note: `You stopped waiting. If ${name.value} still answers, it appears here.` });
    return rows;
}
const rows = computed<Row[]>(() => {
    if (!chat.value) return [];
    const { outgoing, older } = chat.value;
    return [
        ...(older ? [{ id: 'older', older: true }] : []),
        ...spokenTurns(chat.value).flatMap(turnRows),
        ...(outgoing ? [{ id: outgoing.clientId, line: { id: outgoing.clientId, clientId: outgoing.clientId, role: 'user' as const, text: outgoing.text,
            attachments: outgoing.files?.map((file, index) => ({
                id: String(index), name: file.name, mimeType: file.mimeType, sizeBytes: fileSize(file),
            })) } }] : []),
    ];
});
// The same words keep the same object, so only what changed is drawn again.
const drawn = new Map<string, { from: string; message: ReturnType<typeof ensureUiMessage> }>();
function toUi({ id: key, role, text }: Line) {
    const known = drawn.get(key);
    if (known?.from === text) return known.message;
    const message = ensureUiMessage({ id: key, role, text });
    drawn.set(key, { from: text, message });
    return message;
}

const container = ref<HTMLElement>();
const { height } = useObservedElementSize(container);
const viewActive = useCachedViewActivity();
const viewport = useChatViewport({
    get threadId() { return props.recordId ?? undefined; },
    get tabId() { return props.tabId; },
}, id, viewActive, () => !rows.value.length);
const { finePointer, jumpDistance, scroller, containerProps, inputWrapperProps, innerInputContainerProps, captureViewState, restoreViewState } = viewport;
defineExpose({ captureViewState, restoreViewState });
const { enteringMessageKeys, animateMessages, resetArrival, onMessageArrivalEnd } = useMessageArrival();
const lines = computed(() => rows.value.flatMap(row => row.line ?? []));
const prefetchRange = useTranscriptMarkdown({
    messages: lines, toUi, scrollContentKey: id, viewActive, viewport, theme: $theme.current, paused: computed(() => false),
});
const dock = ref<HTMLElement>();
const { height: dockHeight } = useObservedElementSize(dock, undefined, 'border-box');
const inputHeight = computed(() => Math.round(dockHeight.value || DEFAULT_INPUT_HEIGHT));
const bottomPad = computed<number>(previous => !viewActive.value && previous !== undefined ? previous
    : chatBottomPadding(inputHeight.value, height.value, isMobile.value));

// ---- Looking for the answer, while this chat is on the screen
const now = ref(Date.now());
const tool = computed(() => {
    const current = waiting.value?.tools?.at(-1);
    if (current?.state === 'running' && now.value - current.started > TOOL_RUNNING_MS)
        return { ...current, state: 'uncertain' as const };
    return current;
});
let clock: ReturnType<typeof setInterval> | undefined;
let follow: ReturnType<typeof cloud.followChat> | undefined;
const shown = computed(() => viewActive.value && agent.value && !['pending', 'confirm'].includes(agent.value.status) ? id.value : '');
watch(shown, (next, _, cleanup) => {
    resetArrival();
    drawn.clear();
    if (!next) return;
    const following = follow = cloud.followChat(next);
    void cloud.refresh(next).then(following.plan);
    cleanup(following.stop);
}, { immediate: true });
watch([waiting, () => chat.value?.outgoing?.unsure], () => follow?.plan());
watch(() => props.focused && shown.value && !document.hidden && cloud.unread(id.value), unread => {
    if (unread && chat.value?.loaded) cloud.markSeen(id.value);
}, { immediate: true, flush: 'post' });
const onVisible = () => { if (props.focused && !document.hidden && shown.value) cloud.markSeen(shown.value); };
onMounted(() => {
    clock = setInterval(() => { now.value = Date.now(); }, 5000);
    document.addEventListener('visibilitychange', onVisible);
    // A tab restored before anything was read.
    if (!cloud.state.loaded) void cloud.load();
});
onBeforeUnmount(() => {
    clearInterval(clock);
    document.removeEventListener('visibilitychange', onVisible);
});

// ---- Writing
const composer = ref<InstanceType<typeof CloudComposer>>();
const { width: composerWidth } = useObservedElementSize(composer as Ref<ComponentPublicInstance | undefined>, undefined, 'border-box');
const draft = computed({ get: () => chat.value?.draft ?? '', set: text => cloud.setDraft(id.value, text) });
const tooLong = computed(() => excessBytes(draft.value));
const sending = computed(() => !!chat.value?.outgoing && !chat.value.outgoing.unsure);
const paused = computed(() => agent.value?.delivery.kind === 'events' && !agent.value.delivery.ready);
const ready = computed(() => active.value && !paused.value && !waiting.value && !chat.value?.outgoing && !tooLong.value);
/** Tried to send while the last message is on its way or unanswered. */
const impatient = ref(false);
async function send() {
    if (!ready.value) {
        impatient.value = !!waiting.value || sending.value;
        return;
    }
    impatient.value = false;
    const sent = cloud.send(id.value);
    const clientId = chat.value?.outgoing?.clientId;
    await nextTick();
    if (clientId) animateMessages([clientId]);
    scroller.value?.scrollToBottom?.({ smooth: false });
    await sent;
    follow?.plan();
}
watch([startWriting, composer, viewActive], async () => {
    if (!startWriting.value || startWriting.value !== id.value || !composer.value || !viewActive.value) return;
    startWriting.value = undefined;
    await nextTick();
    if (finePointer.value) composer.value?.focus();
}, { immediate: true, flush: 'post' });

// ---- The one thing worth saying above the message box
const about = ref<boolean | 'reconnect'>(false);
const actionError = ref('');
const showPrompt = ref(false);
watch(id, () => { about.value = false; });
watch([id, () => waiting.value?.requestId], ([next], [previous, request]) => {
    if (next !== previous || request) impatient.value = false;
    actionError.value = '';
    showPrompt.value = false;
});
interface Notice { text: string; tone?: 'warning'; actions?: CloudNoticeAction[] }
const notice = computed<Notice | undefined>(() => {
    const current = chat.value;
    if (!current || !agent.value) return undefined;
    const check = { id: 'check', label: 'Check again', busy: current.checking };
    const stop = { id: 'stop', label: 'Stop waiting', busy: current.stopping };
    if (ended.value) return {
        text: `${name.value} is disconnected. You can still read this chat.`,
        actions: [{ id: 'about', label: 'About' }, { id: 'reconnect', label: 'Connect in a new chat' }],
    };
    if (!active.value) return { text: `Finish setting up ${name.value} to write here.`, actions: [{ id: 'about', label: 'Continue' }] };
    if (paused.value) return {
        text: 'Your Dot isn’t monitoring this chat. Resume in ChatGPT, then check again.',
        actions: [{ id: 'about', label: 'How to resume' }, check, ...(waiting.value ? [stop] : [])],
    };
    if (actionError.value) return { text: actionError.value, tone: 'warning', actions: waiting.value ? [check, stop] : undefined };
    if (tooLong.value) return { text: `This message is about ${tooLong.value.toLocaleString()} characters too long. Shorten it to send it.`, tone: 'warning' };
    if (current.sendError) return { text: current.sendError, tone: 'warning' };
    if (current.outgoing?.unsure) return { text: 'We can’t tell yet whether your last message was sent. It won’t be sent twice.', tone: 'warning', actions: [check] };
    if (waiting.value?.alert === 'failed') return {
        text: `${name.value} couldn’t be reached. Your message is kept, and ${name.value} can still read it.`, tone: 'warning',
        actions: [{ id: 'about', label: 'Fix connection' }, stop],
    };
    const recovery = current.museRecovery;
    if (agent.value.delivery.kind === 'hook' && waiting.value && recovery?.requestId === waiting.value.requestId) {
        const unread = waiting.value.state === 'queued';
        if (recovery.stalled) return {
            text: unread ? 'Muse hasn’t picked up your message. Retry delivery without sending another copy.'
                : 'Muse read your message but hasn’t answered. You can ask it to pick up the same request again.',
            tone: 'warning', actions: [{ id: 'retry', label: 'Retry delivery', busy: current.checking }, stop],
        };
        return {
            text: unread ? 'Muse hasn’t picked up your message yet. OR3 is still signaling it.'
                : 'Muse read your message. OR3 is checking for a stalled reply.',
            actions: [{ id: 'about', label: 'Check connection' }, stop],
        };
    }
    if (agent.value.provider !== 'muse' && agent.value.delivery.kind !== 'manual' && waiting.value && tool.value?.state !== 'pending' && (impatient.value || now.value - waiting.value.createdAt > PATIENCE_MS)) return {
        text: `Still waiting for ${name.value}. It may still be working, or asking for your OK in its own app.`, actions: [check, stop],
    };
    if (current.error) return { text: current.error, tone: 'warning', actions: [{ ...check, label: 'Try again' }] };
    return undefined;
});
async function act(what: string) {
    actionError.value = '';
    if (what === 'about' || what === 'reconnect') about.value = what === 'about' || what;
    else if (what === 'check') {
        if (agent.value?.provider === 'chatgpt') await cloud.load();
        await cloud.check(id.value);
    }
    else {
        const current = id.value;
        const request = waiting.value?.requestId;
        const result = what === 'retry' ? await cloud.retryMuse(current) : await cloud.stopWaiting(current);
        if (!result.ok && current === id.value && request === waiting.value?.requestId) actionError.value = result.error;
    }
    // The pressed button may be gone. Keep a keyboard in the chat, but don't open a phone's.
    await nextTick();
    if (!about.value && finePointer.value && document.activeElement === document.body) composer.value?.focus();
}
const waitingAction = computed(() => {
    const current = agent.value;
    if (!active.value || notice.value?.actions?.some(action => action.id === 'stop')) return;
    if (current && waiting.value?.state === 'queued') {
        if (current.delivery.kind === 'manual') return 'manual';
        if (current.delivery.kind === 'hook' && !current.delivery.ready && !backupOnly(current)) return 'setup';
    }
    return 'stop';
});
const deliveryLabel = computed(() => {
    if (!agent.value || !active.value) return '';
    if (backupOnly(agent.value)) return 'Backup only';
    return deliveryOffline(agent.value) ? 'Offline' : '';
});
const announcement = computed(() => [deliveryLabel.value, waiting.value && progress(waiting.value)].filter(Boolean).join('. '));
</script>

<template>
    <main ref="container" :aria-label="name" v-bind="containerProps" class="chat-container-root relative flex h-full min-h-0 w-full flex-col overflow-hidden [container:chat-pane/size] text-[color:var(--md-on-surface)]">
        <template v-if="agent && chat">
            <span class="sr-only" role="status" aria-atomic="true">{{ announcement }}</span>
            <ChatTranscript v-if="rows.length" :viewport="viewport" :items="rows" :item-key="row => row.id" :content-key="id"
                mutation-mode="arbitrary" :padding-bottom="bottomPad" :input-height="inputHeight" :tail-count="0"
                :entering="enteringMessageKeys" class="min-h-0 flex-1" @prefetch-range="prefetchRange" @arrival-end="onMessageArrivalEnd">
                <template #default="{ item: { line, note, waiting: unanswered, older } }">
                    <div v-if="older" class="flex justify-center">
                        <UButton color="neutral" variant="ghost" size="sm" :loading="chat.loadingOlder" :disabled="chat.loadingOlder"
                            @click="cloud.loadOlder(id)">Show earlier messages</UButton>
                    </div>
                    <div v-else-if="note" class="cloud-line" :data-waiting="unanswered || undefined">
                        <span>{{ note }}</span>
                        <template v-if="unanswered && waitingAction">
                            <button v-if="waitingAction === 'manual'" type="button" class="cloud-action"
                                :aria-expanded="showPrompt" @click="showPrompt = !showPrompt">Check in {{ agent.provider === 'grok' ? 'Grok Bot' : 'Muse' }}</button>
                            <button v-else-if="waitingAction === 'setup'" type="button" class="cloud-action"
                                @click="about = true">{{ agent.lastContactAt ? 'Check connection' : 'Finish setup' }}</button>
                            <button type="button" class="cloud-action" :disabled="chat.stopping" :aria-busy="chat.stopping"
                                @click="act('stop')">{{ chat.stopping ? 'Stopping…' : 'Stop waiting' }}</button>
                            <CloudCopyField v-if="waitingAction === 'manual' && showPrompt" prose :label="agent.provider === 'grok' ? 'Message to Grok Bot' : 'Message to Muse'" :value="CHECK_INBOX" />
                        </template>
                    </div>
                    <ChatMessage v-else-if="line" agent :message="toUi(line)" @reuse-text="draft = draft.trim() ? `${draft}\n\n${$event}` : $event">
                        <template v-if="line.receivedAt || line.readAt || line.sentAt" #agent-receipt>
                            <AgentMessageTime v-if="line.receivedAt" :at="line.receivedAt" />
                            <AgentMessageTime v-else-if="line.readAt" :at="line.readAt" :read-by="name" />
                            <AgentMessageTime v-else-if="line.sentAt" :at="line.sentAt" sent />
                        </template>
                        <template #agent-media>
                            <div v-if="line.attachments?.length" class="not-prose flex flex-wrap items-start gap-2" :class="{ 'mt-3': line.text }">
                                <AgentMessageMedia v-for="file in line.attachments" :key="file.id" :thread-id="id + '/' + line.id"
                                    :file="file" :compact="line.role === 'user'" :load="async () => attachmentBlob(await cloud.loadFile(id, line.clientId, file.id))" />
                            </div>
                        </template>
                    </ChatMessage>
                </template>
            </ChatTranscript>
            <div v-else class="flex min-h-0 flex-1 flex-col" :class="chat.loading ? 'justify-end overflow-hidden' : 'items-center justify-center px-4'"
                :style="{ paddingBottom: inputHeight + 'px' }">
                <AgentChatSkeleton v-if="chat.loading && !chat.loaded" />
                <p v-else-if="active" class="max-w-full truncate text-xl font-medium">Message {{ name }}</p>
            </div>
            <div v-bind="inputWrapperProps" class="chat-input-wrapper" :class="inputWrapperClass">
                <div v-bind="innerInputContainerProps" class="chat-inner-input-container relative" :class="innerInputContainerClass">
                    <ChatScrollToBottom v-if="rows.length" :distance="jumpDistance" :gap="bottomPad - inputHeight"
                        @jump="scroller?.scrollToBottom?.($event)" />
                    <div ref="dock" class="flex w-full min-w-0 max-w-[780px] flex-col">
                        <CloudToolReview v-if="shown && tool && ['pending', 'running', 'uncertain'].includes(tool.state)" :key="tool.requestId + tool.callId"
                            :agent-id="id" :review="tool" :name="name"
                            :style="{ width: composerWidth ? `${composerWidth}px` : '100%' }" />
                        <CloudNotice v-else-if="notice" v-bind="notice" class="pointer-events-auto mx-auto mb-2 max-w-[calc(100%-1rem)] md:max-w-full"
                            :style="{ width: composerWidth ? `${composerWidth}px` : '100%' }" @act="act" />
                        <div v-if="!ended || draft || chat.files.length" :class="composerShell?.shellClass ?? 'contents'">
                            <CloudComposer ref="composer" :key="id" v-model="draft" v-model:files="chat.files" :name="name" :ready="ready" :sending="sending"
                                :box-class="['chat-input agent-composer pointer-events-auto w-full mx-auto mb-1 sm:mb-2', composerShell?.dropperClass]"
                                :delivery-label="deliveryLabel"
                                @send="send" @about="about = true" />
                        </div>
                    </div>
                </div>
            </div>
            <CloudAgentDialog v-if="about" :key="id" :agent-id="id" :reconnect="about === 'reconnect'" in-chat @close="about = false" />
        </template>
        <div v-else class="or3-loading-delay m-auto flex flex-col items-center gap-3 px-4 text-center text-sm text-(--md-on-surface-variant)">
            <p role="status">{{ cloud.state.loaded ? 'This chat isn’t in this workspace.' : cloud.state.error || 'Loading conversation…' }}</p>
            <UButton v-if="!cloud.state.loaded && cloud.state.error" color="neutral" variant="soft" @click="cloud.load()">Try again</UButton>
        </div>
    </main>
</template>

<style scoped>
.cloud-line { padding-inline: 1rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
@media (min-width: 640px) { .cloud-line { padding-inline: 1.75rem; } }
.cloud-line[data-waiting] { display: flex; flex-wrap: wrap; align-items: center; column-gap: 0.75rem; min-height: 2.75rem; }
.cloud-action { min-height: 2.75rem; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
.cloud-action:disabled { cursor: wait; }
.cloud-action:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); }
</style>
