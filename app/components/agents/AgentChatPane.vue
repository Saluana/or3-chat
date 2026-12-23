<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Or3Scroll } from 'or3-scroll';
import 'or3-scroll/style.css';
import '~/components/chat/message-list.css';
import ChatScrollToBottom from '~/components/chat/ChatScrollToBottom.vue';
import { useObservedElementSize } from '~/composables/ui/useObservedElementSize';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { isMobile } from '~/state/global';
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';
import AgentAvatar from './AgentAvatar.vue';
import AgentPlan from './AgentPlan.vue';
import AgentToolActivity from './AgentToolActivity.vue';
import AgentMessageMedia from './AgentMessageMedia.vue';
import {
    CHAT_MESSAGE_ROW_CLASS, chatBottomPadding, useChatList,
    DEFAULT_INPUT_HEIGHT, inputWrapperClass, innerInputContainerClass,
} from '~/components/chat/message-layout';
import ChatMessage from '~/components/chat/ChatMessage.vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { ensureUiMessage } from '~/utils/chat/uiMessages';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ recordId?: string | null; paneId: string; tabId?: string }>();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const { thread, binding, turn, working, approvals } = useAgentThreadIsolation(() => props.recordId ?? undefined);
const composer = ref<InstanceType<typeof ChatInputDropper>>();
const scroller = ref<{ scrollToBottom(options?: { smooth: boolean }): void }>();
const container = ref<HTMLElement>();
const { height } = useObservedElementSize(container);
const viewActive = useCachedViewActivity();
const { listProps, finePointer, historyNavigation, jumpDistance, hasScrolledPastTop, updateScroll } = useChatList();
const inputHeight = ref(DEFAULT_INPUT_HEIGHT);
const bottomPad = computed<number>((previous) => {
    if (!viewActive.value && previous !== undefined) return previous;
    return chatBottomPadding(inputHeight.value, height.value, isMobile.value);
});
function onInputResize({ height }: { height: number }) {
    if (height > 0) inputHeight.value = height;
}

const messages = computed(() => thread.value ? session.state.messages[thread.value.id] ?? [] : []);
const last = computed(() => messages.value.at(-1));
const waiting = computed(() => working.value && last.value?.role === 'user' && !approvals.value.length);
const displayMessages = computed(() => {
    const prompt = last.value;
    const rows = messages.value;
    if (!waiting.value || !prompt) return rows;
    // ChatMessage renders the normal chat loader for an empty pending reply.
    // Keep it out of history and reuse its row when the first delta arrives.
    return [...rows, {
        id: `stream:${prompt.requestId ?? prompt.threadId}`,
        requestId: prompt.requestId,
        role: 'assistant' as const,
        content: '',
        streaming: true,
        attachmentNames: undefined,
        media: undefined,
    }];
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
const progress = computed(() => thread.value && session.state.progress[thread.value.id]?.trim());
const failure = computed(() => {
    const message = last.value;
    if (!message?.requestId || message.role !== 'user' || binding.value?.status !== 'connected') return '';
    const turn = session.state.turns[message.requestId];
    if (turn?.state !== 'failed') return '';
    return turn.reason || 'The agent couldn’t complete this request.';
});

watch(() => thread.value?.id, id => {
    historyNavigation.value = false;
    hasScrolledPastTop.value = false;
    if (id) void session.openThread(id);
}, { immediate: true });
onBeforeUnmount(() => {
    if (session.state.activeThreadId === props.recordId) void session.openThread(null);
});
// Follow a new local send immediately. Incoming updates, including the
// connector's echo of this prompt, must respect the reader's scroll position.
watch(() => last.value?.id, (id, previous) => {
    if (id?.startsWith('local:') && !previous?.startsWith('local:')) {
        scroller.value?.scrollToBottom({ smooth: false });
    }
}, { flush: 'post' });
</script>

<template>
    <main ref="container" class="chat-container-root relative flex h-full min-h-0 w-full flex-col overflow-hidden [container:chat-pane/size] text-[color:var(--md-on-surface)]">
        <template v-if="thread && binding">
            <header class="flex justify-center px-4 py-2.5">
                <div class="agent-name">
                    <AgentAvatar :agent-key="binding.agentKey" size="sm" />
                    <span class="truncate">{{ binding.displayName }}</span>
                    <span v-if="waiting && progress && progress !== 'Thinking'"
                        class="max-w-[40cqw] truncate text-xs font-normal text-(--md-on-surface-variant)"
                        :title="progress">{{ progress }}</span>
                    <span class="sr-only" role="status" aria-atomic="true">
                        {{ waiting ? progress || 'Waiting for ' + binding.displayName : '' }}
                    </span>
                </div>
            </header>
            <!-- Connector echoes and replay can replace keys inside the list. -->
            <Or3Scroll
                v-if="displayMessages.length"
                ref="scroller"
                v-bind="listProps"
                :items="displayMessages"
                item-key="id"
                :content-key="thread.id"
                mutation-mode="arbitrary"
                maintain-bottom
                :padding-bottom="bottomPad"
                :tail-count="retainedImageRows"
                class="chat-message-list min-h-0 flex-1"
                :class="{ 'chat-stable-rows': retainedImageRows > 0 }"
                :data-scrolled="hasScrolledPastTop || undefined"
                :style="{ scrollbarGutter: 'stable', '--composer-height': inputHeight + 'px' }"
                @wheel.passive="historyNavigation = true"
                @touchmove.passive="historyNavigation = true"
                @pointerdown.self="historyNavigation = true"
                @keydown="historyNavigation = true"
                @focusin="historyNavigation = true"
                @scroll="viewActive && updateScroll($event)"
            >
                <template #default="{ item: message }">
                    <div :key="message.id" class="chat-message-row" :class="CHAT_MESSAGE_ROW_CLASS" :data-msg-id="message.id">
                        <ChatMessage agent
                            :agent-attachment-names="message.media?.length ? undefined : message.attachmentNames"
                            :message="ensureUiMessage({ id: message.id, role: message.role, text: message.content, pending: message.streaming })"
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
                            :awaiting-decision="approvals.some(a => a.requestId === message.requestId)" />
                        <p v-if="failure && message.id === last?.id" role="alert" class="px-4 py-3 text-sm text-error">{{ failure }}</p>
                    </div>
                </template>
            </Or3Scroll>
            <div v-else class="flex min-h-0 flex-1 items-center justify-center" :style="{ paddingBottom: inputHeight + 'px' }">
                <p v-if="!working" class="text-xl font-medium">Message {{ binding.displayName }}</p>
            </div>
            <div class="chat-input-wrapper" :class="inputWrapperClass">
                <div class="chat-inner-input-container relative" :class="innerInputContainerClass">
                    <ChatScrollToBottom v-if="displayMessages.length"
                        :distance="jumpDistance" :gap="bottomPad - inputHeight"
                        @jump="scroller?.scrollToBottom($event)" />
                    <ChatInputDropper ref="composer" :key="thread.id" :thread-id="thread.id" :pane-id="paneId" :tab-id="tabId"
                        :streaming="working" class="chat-input agent-composer pointer-events-auto w-full max-w-[780px] mx-auto mb-1 sm:mb-2"
                        @resize="onInputResize"
                        @agent-thread-created="openAgentThread($event.threadId)" />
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
