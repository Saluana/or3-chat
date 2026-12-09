<template>
    <div
        :class="[
            `cm-${roleVariant}`,
            'chat-message-container',
            'group',
            outerClass,
            messageContainerProps?.class || '',
        ]"
        :data-theme-matches="messageContainerProps?.['data-theme-matches']"
        class="p-2 min-w-[140px] max-w-full rounded-[var(--md-border-radius)] first:mt-3 first:mb-6 not-first:my-6 relative"
    >
        <component
            :is="customMessageRenderer"
            v-if="customMessageRenderer"
            :message="props.message"
            :thread-id="props.threadId"
            :retrieval-available="props.historyRetrievalAvailable"
            @view-compaction-source="emit('view-compaction-source', $event)"
            @content-resize="emit('content-resize')"
            @view-related-thread="emit('view-related-thread', $event)"
        />

        <section
            v-else-if="props.message.isWorkflow"
            class="space-y-2"
            aria-label="Workflow run"
        >
            <div class="font-medium">
                {{ props.message.workflowState?.workflowName || 'Workflow' }}
            </div>
            <p class="text-sm opacity-70">
                Status:
                {{
                    props.message.workflowState?.executionState || 'unavailable'
                }}
            </p>
            <p
                v-if="props.message.workflowState?.prompt"
                class="text-sm whitespace-pre-wrap break-words"
            >
                Prompt: {{ props.message.workflowState.prompt }}
            </p>
            <p
                v-if="workflowFallbackError"
                class="text-sm text-red-600 whitespace-pre-wrap break-words"
                role="alert"
            >
                {{ workflowFallbackError }}
            </p>
            <p
                v-if="props.message.workflowState?.finalOutput"
                class="whitespace-pre-wrap break-words"
            >
                {{ props.message.workflowState.finalOutput }}
            </p>
            <p v-else class="text-sm opacity-70">
                Open Workflows to view run details.
            </p>
        </section>

        <!-- Regular Chat Message Handling -->
        <template v-else>
            <!-- Attachments bar (above message content) -->
            <div
                v-if="props.message.role === 'user' && hashList.length"
                class="attachments-bar mb-3"
            >
                <!-- Collapsed: show compact row of thumbnails -->
                <div
                    v-if="!expanded"
                    class="attachments-row flex flex-wrap gap-2.5"
                >
                    <button
                        v-for="(hash, idx) in displayedHashes"
                        :key="`${hash}-${idx}`"
                        type="button"
                        class="attachment-item flex items-center gap-2.5 pl-1.5 pr-3 py-1.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-white/10 hover:bg-white/15 active:bg-white/20 transition-colors cursor-pointer shadow-sm"
                        @click="toggleExpanded"
                        :aria-label="'View attachment ' + (idx + 1)"
                    >
                        <!-- PDF thumbnail -->
                        <template v-if="pdfMeta[hash]">
                            <div
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-red-500/15 dark:bg-red-500/30 rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-[length:var(--md-border-width)] border-red-500/25 dark:border-red-400/30"
                            >
                                <span
                                    class="text-[11px] font-bold text-red-700 dark:text-red-200 tracking-wide"
                                    >PDF</span
                                >
                            </div>
                            <div
                                class="attachment-info flex flex-col min-w-0 gap-0.5"
                            >
                                <span
                                    class="attachment-name text-[13px] font-medium truncate max-w-[168px] leading-tight"
                                >
                                    {{ getAttachmentName(hash, idx) }}
                                </span>
                                <span
                                    class="attachment-type text-[11px] opacity-50"
                                    >Document</span
                                >
                            </div>
                        </template>
                        <!-- Image thumbnail -->
                        <template
                            v-else-if="thumbnails[hash]?.status === 'ready'"
                        >
                            <img
                                :src="thumbnails[hash]?.url"
                                :data-file-hash="hash"
                                :width="thumbnails[hash]?.width"
                                :height="thumbnails[hash]?.height"
                                :style="
                                    thumbnails[hash]?.width &&
                                    thumbnails[hash]?.height
                                        ? {
                                              aspectRatio: `${thumbnails[hash]?.width} / ${thumbnails[hash]?.height}`,
                                          }
                                        : undefined
                                "
                                :alt="'Attachment ' + (idx + 1)"
                                class="attachment-thumb w-10 h-10 object-cover rounded-[var(--md-border-radius-small,var(--md-border-radius))]"
                                draggable="false"
                            />
                            <div
                                class="attachment-info flex flex-col min-w-0 gap-0.5"
                            >
                                <span
                                    class="attachment-name text-[13px] font-medium truncate max-w-[168px] leading-tight"
                                >
                                    {{ getImageName(hash, idx) || `Image ${idx + 1}` }}
                                </span>
                                <span
                                    class="attachment-type text-[11px] opacity-50"
                                    >Image</span
                                >
                            </div>
                        </template>
                        <!-- Loading state -->
                        <template
                            v-else-if="thumbnails[hash]?.status === 'loading'"
                        >
                            <div
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-white/10 rounded-[var(--md-border-radius-small,var(--md-border-radius))] animate-pulse"
                            >
                                <span class="text-xs opacity-40">···</span>
                            </div>
                            <div
                                class="attachment-info flex flex-col min-w-0 gap-0.5"
                            >
                                <span
                                    class="attachment-name text-[13px] font-medium opacity-40"
                                    >Loading…</span
                                >
                            </div>
                        </template>
                        <!-- Error state -->
                        <template v-else>
                            <div
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-white/10 rounded-[var(--md-border-radius-small,var(--md-border-radius))]"
                            >
                                <span class="text-xs opacity-40">?</span>
                            </div>
                            <div
                                class="attachment-info flex flex-col min-w-0 gap-0.5"
                            >
                                <span
                                    class="attachment-name text-[13px] font-medium opacity-40"
                                    >File</span
                                >
                            </div>
                        </template>
                    </button>
                    <!-- Show more indicator if there are hidden attachments -->
                    <button
                        v-if="hashList.length > maxDisplayedThumbs"
                        type="button"
                        class="attachment-more flex items-center justify-center px-4 py-1.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-white/10 hover:bg-white/15 active:bg-white/20 transition-colors cursor-pointer text-[13px] font-medium shadow-sm"
                        @click="toggleExpanded"
                    >
                        +{{ hashList.length - maxDisplayedThumbs }} more
                    </button>
                </div>
            </div>

            <div class="grid grid-cols-[minmax(0,1fr)] [&>*]:col-start-1 [&>*]:row-start-1">
            <div
                v-if="!editing"
                :class="[
                    'loading-wrapper',
                    `cm-content-${roleVariant}`,
                    innerClass,
                    animatingVersion && 'or3-new-content',
                ]"
                ref="contentEl"
            >
                <Transition name="or3-reveal">
                <div
                    v-if="responseError"
                    role="alert"
                    aria-label="Response failed"
                    class="mb-3 flex items-start gap-2 rounded-[var(--md-border-radius-small,var(--md-border-radius))] border border-(--md-error)/30 bg-(--md-error-container)/40 px-3 py-2 text-sm text-(--md-on-error-container)"
                >
                    <UIcon
                        :name="warningIcon"
                        class="mt-0.5 size-4 shrink-0 text-(--md-error)"
                        aria-hidden="true"
                    />
                    <p class="m-0! min-w-0 whitespace-pre-wrap wrap-anywhere">
                        {{ responseError }}
                    </p>
                </div>
                </Transition>
                <p
                    v-if="!responseError && responseNotice && completionNotice !== 'output_limit'"
                    role="status"
                    class="mb-3 text-sm opacity-70"
                >
                    {{ responseNotice }}
                </p>
                <span v-if="props.message.edited" class="block text-xs opacity-60">Edited</span>
                <Transition name="or3-fade" appear>
                <LoadingGenerating
                    v-if="
                        props.message.role === 'assistant' &&
                        props.message.pending &&
                        !hasContent &&
                        !hasOrderedAssistantParts &&
                        !props.message.reasoning_text
                    "
                    class="loading-generating"
                />
                </Transition>
                <div
                    class="reasoning-accordion-wrapper"
                    v-if="
                        props.message.role === 'assistant' &&
                        props.message.reasoning_text
                    "
                >
                    <ReasoningAccordion
                        class="reasoning-accordion"
                        :content="props.message.reasoning_text"
                        :streaming="isStreamingReasoning as boolean"
                        :pending="props.message.pending === true"
                    />
                </div>

                <span
                    v-if="
                        props.message.role === 'user' &&
                        props.message.cardOrigin
                    "
                    class="text-xs opacity-60"
                    data-card-origin
                    >via {{ props.message.cardOrigin.label }}</span
                >
                <!-- Tool Call Indicators -->
                <ChatToolBlock
                    v-if="
                        props.message.role === 'assistant' &&
                        !hasOrderedToolParts &&
                        messageToolCalls?.length
                    "
                    :tool-calls="messageToolCalls"
                    :message="toolCardMessage"
                    @resize="emit('content-resize')"
                />

                <div
                    v-if="hasContent || hasOrderedAssistantParts"
                    :class="[
                        'message-body min-w-0 max-w-full overflow-x-hidden',
                        `cm-body-${roleVariant}`,
                    ]"
                >
                    <div
                        v-if="props.message.role === 'user'"
                        :class="[
                            'whitespace-pre-wrap wrap-anywhere max-w-full relative',
                            'cm-text-user',
                        ]"
                    >
                        <div
                            :class="{
                                'line-clamp-6 overflow-hidden':
                                    isUserMessageCollapsed && shouldCollapse,
                            }"
                        >
                            {{ props.message.text }}
                        </div>
                        <button
                            v-if="shouldCollapse"
                            @click="toggleUserMessage"
                            class="mt-2 text-sm underline hover:no-underline opacity-80 hover:opacity-100 transition-opacity"
                        >
                            {{
                                isUserMessageCollapsed
                                    ? 'Read more'
                                    : 'Show less'
                            }}
                        </button>
                    </div>
                    <template v-else-if="hasOrderedAssistantParts">
                        <template
                            v-for="part in orderedAssistantBlocks"
                            :key="part.id"
                        >
                            <StreamMarkdown
                                v-if="part.type === 'text'"
                                :components="chatMarkdownComponents"
                                :content="processAssistantMarkdown(part.text)"
                                :shiki-theme="currentShikiTheme"
                                :class="[
                                    streamMdClasses,
                                    'cm-markdown-assistant',
                                ]"
                                :allowed-image-prefixes="[
                                    'data:image/',
                                    'blob:',
                                ]"
                                :parse-incomplete-markdown="
                                    props.message.pending === true &&
                                    part.id === lastOrderedTextPartId
                                "
                                code-block-show-line-numbers
                                class="[&>p:first-child]:mt-0 [&>p:last-child]:mb-0 prose-headings:first:mt-5!"
                            />
                            <ChatToolBlock
                                v-else
                                :tool-calls="part.toolCalls"
                                :message="toolCardMessage"
                                @resize="emit('content-resize')"
                            />
                        </template>
                    </template>
                    <StreamMarkdown
                        :key="props.message.id"
                        v-else
                        :components="chatMarkdownComponents"
                        :content="processedAssistantMarkdown"
                        :shiki-theme="currentShikiTheme"
                        :class="[streamMdClasses, 'cm-markdown-assistant']"
                        :allowed-image-prefixes="['data:image/', 'blob:']"
                        :parse-incomplete-markdown="
                            props.message.pending === true
                        "
                        code-block-show-line-numbers
                        class="[&>p:first-child]:mt-0 [&>p:last-child]:mb-0 prose-headings:first:mt-5!"
                    />
                    <!-- legacy rendered html path removed -->
                </div>
                <ChatToolCardsEnd
                    v-if="props.message.role === 'assistant' && messageToolCalls?.length"
                    :message="toolCardMessage"
                    :tool-calls="messageToolCalls"
                    @resize="emit('content-resize')"
                />
                <p
                    v-if="responseNotice && completionNotice === 'output_limit'"
                    role="status"
                    class="mt-2 text-sm opacity-70"
                >
                    {{ responseNotice }}
                </p>
            </div>
            <!-- Editing surface -->
            <Transition name="or3-fade" @before-leave="makeLeavingInert">
            <div
                v-if="editing"
                :class="['w-full', `cm-editor-${roleVariant}`]"
                ref="editorRoot"
            >
                <LazyChatMessageEditor
                    hydrate-on-interaction="focus"
                    v-model="draft"
                    :plain-text="props.message.role === 'user'"
                    :autofocus="true"
                    :focus-delay="120"
                    @submit="saveEdit"
                    @cancel="wrappedCancelEdit"
                />
                <div
                    class="cm-editor-actions flex w-full justify-end gap-2 mt-2"
                >
                    <UButton
                        v-bind="cancelEditButtonProps"
                        :disabled="saving"
                        @click="wrappedCancelEdit"
                        >Cancel</UButton
                    >
                    <UButton
                        v-bind="saveEditButtonProps"
                        @click="saveEdit"
                        :loading="saving"
                        >Save</UButton
                    >
                </div>
            </div>

            </Transition>
            </div>

            <!-- Expanded grid -->
            <MessageAttachmentsGallery
                v-if="hashList.length && expanded"
                :hashes="hashList"
                :names="attachmentNames"
                @collapse="toggleExpanded"
            />

            <!-- Desktop actions overlap the border; narrow panes keep them in flow. -->
            <!-- A streaming reply keeps the row's space but hides its buttons, so
                 nothing flickers or becomes focusable until the reply is done. -->
            <div
                v-if="!editing && interactive"
                role="group"
                aria-label="Message actions"
                :inert="props.message.pending || undefined"
                :data-pending="Boolean(props.message.pending)"
                :class="[
                    'cm-actions flex z-10',
                    `cm-actions-${roleVariant}`,
                    props.message.answerVersions && 'cm-actions-versioned',
                ]"
            >
                <UFieldGroup
                    class="bg-(--md-surface) rounded-[var(--md-border-radius-small,var(--md-border-radius))] cm-action-group"
                >
                    <UTooltip
                        :delay-duration="500"
                        text="Copy"
                        :teleport="true"
                    >
                        <UButton
                            v-bind="copyButtonProps"
                            aria-label="Copy message"
                            @click="copyMessage"
                        ></UButton>
                    </UTooltip>
                    <UTooltip
                        v-if="props.canRetry"
                        :delay-duration="500"
                        text="Retry"
                        :popper="{ strategy: 'fixed' }"
                        :teleport="true"
                    >
                        <UButton
                            v-bind="retryButtonProps"
                            aria-label="Retry message"
                            :disabled="props.retryDisabled"
                            @click="onRetry"
                        ></UButton>
                    </UTooltip>
                    <UTooltip
                        v-if="showContinueButton"
                        :delay-duration="500"
                        text="Continue"
                        :popper="{ strategy: 'fixed' }"
                        :teleport="true"
                    >
                        <UButton
                            v-bind="continueButtonProps"
                            aria-label="Continue generation"
                            @click="onContinue"
                        ></UButton>
                    </UTooltip>
                    <UTooltip
                        :delay-duration="500"
                        text="Branch"
                        :teleport="true"
                    >
                        <UButton
                            v-bind="branchButtonProps"
                            aria-label="Branch conversation"
                            :disabled="
                                props.message.pending === true || branching
                            "
                            @click="onBranch"
                        ></UButton>
                    </UTooltip>
                    <UTooltip
                        :delay-duration="500"
                        text="Edit"
                        :teleport="true"
                    >
                        <UButton
                            ref="editButton"
                            v-bind="editButtonProps"
                            aria-label="Edit message"
                            :disabled="props.message.pending === true"
                            @click="wrappedBeginEdit"
                        ></UButton>
                    </UTooltip>
                    <UTooltip
                        v-if="projectMessageContext?.canRemember && !props.message.pending"
                        :delay-duration="500"
                        text="Remember for this project"
                        :teleport="true"
                    >
                        <UButton
                            v-bind="pluginActionButtonProps"
                            :icon="saveMemoryIcon"
                            aria-label="Remember for this project"
                            @click="projectMessageContext?.startRemember()"
                        />
                    </UTooltip>
                    <!-- Dynamically registered plugin actions -->
                    <template v-for="action in extraActions" :key="action.id">
                        <UTooltip
                            :delay-duration="500"
                            :text="
                                action.disabledReason?.(
                                    messageActionContext()
                                ) || action.tooltip
                            "
                            :teleport="true"
                        >
                            <UButton
                                v-bind="pluginActionButtonProps"
                                :icon="action.icon"
                                :aria-label="action.tooltip || action.id"
                                :disabled="
                                    action.disabled?.(messageActionContext())
                                "
                                @click="() => runExtraAction(action)"
                            ></UButton>
                        </UTooltip>
                    </template>
                </UFieldGroup>
                <UTooltip
                    v-if="usageLabel"
                    v-model:open="usageOpen"
                    :delay-duration="300"
                    :disable-closing-trigger="true"
                    :teleport="true"
                    :ui="{ content: USAGE_TOOLTIP_CONTENT }"
                >
                    <span
                        class="cm-usage"
                        role="note"
                        data-testid="message-usage"
                        :aria-label="usageLabel.description"
                        @pointerdown="onUsagePointerDown"
                        @click="onUsageClick"
                    >
                        <UIcon
                            :name="usageIcon"
                            class="cm-usage-icon"
                            aria-hidden="true"
                        />{{ usageLabel.text }}</span
                    >
                    <template #content>
                        <div
                            class="flex w-[208px] flex-col gap-2 px-3 py-2.5 text-[12px] leading-[18px] tabular-nums"
                        >
                            <div
                                class="flex items-center gap-1.5 font-medium text-(--md-on-surface-variant)"
                            >
                                <UIcon
                                    :name="usageIcon"
                                    class="size-3.5"
                                    aria-hidden="true"
                                />
                                Usage
                            </div>
                            <dl
                                class="m-0 grid grid-cols-[1fr_auto] gap-x-6 gap-y-1"
                            >
                                <template
                                    v-for="row in usageLabel.rows"
                                    :key="row.label"
                                >
                                    <div
                                        v-if="row.label === 'Total'"
                                        class="col-span-2 my-0.5 h-px bg-(--md-border-color)"
                                    />
                                    <dt class="text-(--md-on-surface-variant)">
                                        {{ row.label }}
                                    </dt>
                                    <dd
                                        class="m-0 text-right"
                                        :class="[
                                            row.strong && 'font-semibold',
                                            row.muted &&
                                                'text-(--md-on-surface-variant)',
                                        ]"
                                    >
                                        {{ row.value }}
                                    </dd>
                                </template>
                            </dl>
                            <span
                                v-if="usageLabel.model"
                                class="break-all text-[11px] leading-4 text-(--md-on-surface-variant)"
                                >{{ usageLabel.model }}</span
                            >
                        </div>
                    </template>
                </UTooltip>
                <div v-if="props.message.answerVersions" class="cm-answer-versions" role="group" aria-label="Answer versions">
                    <UButton
                        v-bind="pluginActionButtonProps"
                        class="cm-version-arrow"
                        :icon="previousIcon"
                        aria-label="Previous answer version"
                        :disabled="props.revisionDisabled || !props.message.answerVersions.previousId"
                        @click="selectAnswerVersion(props.message.answerVersions.previousId)"
                    />
                    <span class="cm-version-count" aria-live="polite">
                        {{ props.message.answerVersions.position }} / {{ props.message.answerVersions.total }}
                    </span>
                    <UButton
                        v-bind="pluginActionButtonProps"
                        class="cm-version-arrow"
                        :icon="nextIcon"
                        aria-label="Next answer version"
                        :disabled="props.revisionDisabled || !props.message.answerVersions.nextId"
                        @click="selectAnswerVersion(props.message.answerVersions.nextId)"
                    />
                </div>
            </div>
        </template>
        <ProjectMessageContext ref="projectMessageContext" :thread-id="props.threadId" :message-id="props.message.id" :text="props.message.text" />
        <ThreadChildLinks
            v-if="props.message.id && !props.message.pending"
            :thread-id="props.threadId"
            :message-id="props.message.id"
            :tool-result-message-ids="props.message.toolResultMessageIds"
            @navigate="emit('view-related-thread', $event)"
        />
    </div>
</template>

<script setup lang="ts">
import { policyString } from '~~/shared/config/operator-policy';
import { assistantMessageParts } from '~/utils/chat/assistant-message-parts';
import { toolCallForDisplay } from '~/utils/chat/tool-routing';
import { resolveToolCard } from '~/composables/chat/tool-cards';
import ChatToolBlock from './tool-cards/ChatToolBlock.vue';
import ChatToolCardsEnd from './tool-cards/ChatToolCardsEnd.vue';
import ThreadChildLinks from './ThreadChildLinks.vue';
import {
    computed,
    ref,
    watch,
    nextTick,
    onMounted,
    onBeforeUnmount,
    type ComponentPublicInstance,
} from 'vue';
import LoadingGenerating from './LoadingGenerating.vue';
import { disclosureMotionDuration, makeLeavingInert } from '~/utils/motion';
import MessageAttachmentsGallery from './MessageAttachmentsGallery.vue';
import { shallowRef } from 'vue';
import { useToast } from '#imports';
import { presentError } from '~~/shared/errors';
import { getWorkspaceGeneration } from '~/db/client';
import type {
    ToolCallInfo,
    UiChatMessage,
    UiChatMessagePart,
} from '~/utils/chat/uiMessages';
import type { ChatMessageAction } from '~/composables/chat/useMessageActions';
import { StreamMarkdown, streamMarkdownComponents } from '~/utils/stream-markdown';
import ChatMessageImage from './ChatMessageImage.vue';
import ReasoningAccordion from './ReasoningAccordion.vue';
import { useRafFn, useClipboard } from '@vueuse/core';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useMessageThumbnails } from '~/composables/chat/useMessageThumbnails';
import {
    processAssistantMarkdown,
    useMessageMarkdown,
} from '~/composables/chat/useMessageMarkdown';
import { useMessageEditing } from '~/composables/chat/useMessageEditing';
import ProjectMessageContext from '~/components/projects/ProjectMessageContext.vue';
import { useMessageActions } from '~/composables/chat/useMessageActions';
import { resolveMessageRenderer } from '~/composables/chat/message-renderers';
import { readAiCompletionNotice } from '~~/shared/ai/events';
import { buildUsageLabel } from '~/utils/chat/usage-label';
import type { ToolCardMessage } from '~/utils/chat/tool-card-context';

// UI message now exposed as UiChatMessage with .text field
type UIMessage = UiChatMessage & { pre_html?: string };
type MessageWithUiState = UIMessage & { _expanded?: boolean };
const props = withDefaults(
    defineProps<{
        message: MessageWithUiState;
        threadId?: string;
        interactive?: boolean;
        canRetry?: boolean;
        retryDisabled?: boolean;
        revisionDisabled?: boolean;
        compactionAction?: { start: (anchorMessageId?: string) => Promise<void>; blockedReason?: string };
        historyRetrievalAvailable?: boolean;
    }>(),
    { interactive: true },
);
const toast = useToast();
const completionNotice = computed(() => readAiCompletionNotice(props.message.error));
const responseNotice = computed(() => {
    if (props.message.role !== 'assistant' || props.message.pending) return null;
    switch (completionNotice.value) {
        case 'output_limit': return 'Output limit reached.';
        case 'provider_refused': return 'The provider refused or filtered this response.';
        case 'provider_incomplete': return 'The provider ended this response early.';
        default: return ['stopped', 'Background response aborted', 'aborted'].includes(props.message.error ?? '')
            ? 'Response stopped. You can retry or continue the conversation.' : null;
    }
});
const animatingVersion = ref(false);
let versionTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => props.message.answerVersions?.versionId, (next, previous) => {
    if (!next || !previous || next === previous) return;
    const duration = disclosureMotionDuration();
    if (!duration) return;
    clearTimeout(versionTimer);
    animatingVersion.value = true;
    versionTimer = setTimeout(() => { animatingVersion.value = false; }, duration + 34);
});
onBeforeUnmount(() => clearTimeout(versionTimer));

const responseError = computed(() => props.message.role === 'assistant' && !props.message.pending &&
    props.message.error && !responseNotice.value
    ? presentError(props.message.errorEnvelope ?? props.message.error, { code: 'ERR_STREAM_FAILURE' }).message : null);
const projectMessageContext = ref<InstanceType<typeof ProjectMessageContext>>();
const customMessageRenderer = computed(
    () => resolveMessageRenderer(props.message)?.component ?? null
);
const workflowFallbackError = computed(() =>
    Object.values(props.message.workflowState?.nodeStates ?? {})
        .find((node) => node.status === 'error' && node.error)?.error ?? null
);
const emit = defineEmits<{
    (e: 'retry', id: string): void;
    (e: 'select-answer-version', currentId: string, targetId: string): void;
    (e: 'continue', id: string): void;
    (e: 'branch', id: string, source?: { originThreadId: string; anchorMessageId: string; generation: number }): void;
    (e: 'edited', payload: { id: string; content: string }): void;
    (e: 'begin-edit', id: string): void;
    (e: 'cancel-edit', id: string): void;
    (e: 'save-edit', id: string): void;
    (e: 'content-resize'): void;
    (e: 'view-compaction-source', target: { threadId: string; messageId: string; originThreadId: string; scrollMessageId?: string }): void;
    (e: 'view-related-thread', target: { threadId: string; originThreadId: string; anchorMessageId: string; generation: number }): void;
}>();

const warningIcon = useIcon('ui.warning');
const copyIcon = useIcon('chat.message.copy');
const copiedIcon = useIcon('ui.check');
const copied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
const retryIcon = useIcon('chat.message.retry');
const usageIcon = useIcon('chat.message.usage');
const continueIcon = useIcon('chat.message.continue');
const branchIcon = useIcon('chat.message.branch');
const editIcon = useIcon('chat.message.edit');
const saveMemoryIcon = useIcon('sidebar.project.memory');
const previousIcon = useIcon('ui.chevron.left');
const nextIcon = useIcon('ui.chevron.right');

const copyButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.copy',
    isNuxtUI: true,
});
const retryButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.retry',
    isNuxtUI: true,
});
const continueButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.continue',
    isNuxtUI: true,
});
const branchButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.branch',
    isNuxtUI: true,
});
const editButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.edit',
    isNuxtUI: true,
});
const pluginActionButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.plugin-action',
    isNuxtUI: true,
});
const saveEditButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.save-edit',
    isNuxtUI: true,
});
const cancelEditButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.cancel-edit',
    isNuxtUI: true,
});
const messageContainerOverrides = useThemeOverrides(
    computed(() => ({
        component: 'div',
        context: 'message',
        identifier:
            props.message.role === 'user'
                ? 'message.user-container'
                : 'message.assistant-container',
        isNuxtUI: false,
    }))
);

// Theme overrides for message buttons
const copyButtonProps = computed(() => ({
    icon: copyIcon.value,
    color: 'info' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...copyButtonOverrides.value,
    ...(copied.value ? { icon: copiedIcon.value } : {}),
}));

const retryButtonProps = computed(() => ({
    icon: retryIcon.value,
    color: 'info' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...retryButtonOverrides.value,
}));

const continueButtonProps = computed(() => ({
    icon: continueIcon.value || 'heroicons:play-20-solid',
    color: 'success' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...continueButtonOverrides.value,
}));

const branchButtonProps = computed(() => ({
    icon: branchIcon.value,
    color: 'info' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...branchButtonOverrides.value,
}));

const editButtonProps = computed(() => ({
    icon: editIcon.value,
    color: 'info' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...editButtonOverrides.value,
}));

const pluginActionButtonProps = computed(() => ({
    color: 'info' as const,
    size: 'sm' as const,
    class: 'text-black dark:text-white/95 flex items-center justify-center',
    ...pluginActionButtonOverrides.value,
}));

const saveEditButtonProps = computed(() => ({
    size: 'sm' as const,
    color: 'success' as const,
    class: 'theme-btn',
    ...saveEditButtonOverrides.value,
}));

const cancelEditButtonProps = computed(() => ({
    size: 'sm' as const,
    color: 'error' as const,
    class: 'theme-btn',
    ...cancelEditButtonOverrides.value,
}));

const messageContainerProps = computed(() => messageContainerOverrides.value);

const roleVariant = computed<'user' | 'assistant'>(() =>
    props.message.role === 'user' ? 'user' : 'assistant'
);

const showContinueButton = computed(
    () =>
        props.message.role === 'assistant' &&
        !props.message.pending &&
        Boolean(props.message.text?.trim()) &&
        (completionNotice.value ? completionNotice.value === 'output_limit' : Boolean(props.message.error))
);

// The usage tooltip is a themed card (surface, border, elevation) rather than the
// inverted dark pill, so it reads well in light and dark (dark lifts the card, as
// its shadow is invisible there).
const USAGE_TOOLTIP_CONTENT =
    'p-0 ring-0 rounded-[var(--md-border-radius,10px)] border-[length:var(--md-border-width,1px)] border-[color:var(--md-border-color)] bg-(--md-surface) dark:bg-(--md-surface-container) text-(--md-on-surface) shadow-[var(--app-elevation-high,0_8px_24px_rgb(0_0_0/0.12))]';

// Tooltips never open for touch, so a tap toggles the usage card instead. The
// state is read at pointerdown: a tap outside the open card dismisses it first.
const usageOpen = ref(false);
let usageOpenAtTouch: boolean | undefined;
function onUsagePointerDown(event: PointerEvent) {
    usageOpenAtTouch = event.pointerType === 'mouse' ? undefined : usageOpen.value;
}
function onUsageClick() {
    if (usageOpenAtTouch !== undefined) usageOpen.value = !usageOpenAtTouch;
    usageOpenAtTouch = undefined;
}

// Per-reply tokens and cost; themes opt in by displaying `.cm-usage`.
const usageLabel = computed(() =>
    props.message.role === 'assistant' && !props.message.pending
        ? buildUsageLabel(props.message.usage)
        : undefined
);

const isStreamingReasoning = computed(() => {
    return (
        Boolean(props.message.reasoning_text) &&
        props.message.pending === true &&
        !props.message.error &&
        !hasContent.value
    );
});

// User message collapse/expand
const isUserMessageCollapsed = ref(true);
const shouldCollapse = computed(() => {
    if (props.message.role !== 'user') return false;
    const lines = (props.message.text || '').split('\n').length;
    return lines > 6;
});

function toggleUserMessage() {
    isUserMessageCollapsed.value = !isUserMessageCollapsed.value;
}

const outerClass = computed(() => ({
    'bg-primary text-white dark:text-white/95 retro-message-user px-4 w-fit max-w-full self-end ml-auto pb-5 min-w-0':
        props.message.role === 'user',
    'bg-white/5 chat-assistant-surface retro-message-assistant w-full min-w-0':
        props.message.role === 'assistant',
}));

const innerClass = computed(() => ({
    // Added Tailwind Typography per-element utilities for tables (no custom CSS)
    'prose max-w-none dark:text-white/95 dark:prose-headings:text-white/95! w-full leading-[1.5] prose-p:leading-normal prose-li:leading-normal prose-li:my-1 prose-ol:pl-5 prose-ul:pl-5 prose-headings:leading-tight prose-strong:font-semibold prose-h1:text-[28px] prose-pre:bg-[var(--md-surface-container)]/80 prose-pre:border-[length:var(--md-border-width-subtle,var(--md-border-width))] prose-pre:border-[color:var(--md-border-color)] prose-pre:text-[var(--md-on-surface)] prose-code:text-[var(--md-on-surface)] prose-code:font-[inherit] prose-pre:font-[inherit] prose-h2:text-[24px] prose-h3:text-[20px] p-1 sm:px-5 sm:pb-5 sm:pt-2':
        props.message.role === 'assistant',
}));

// Detect if assistant message currently has any textual content yet
const hasContent = computed(() => (props.message.text || '').trim().length > 0);
const terminalToolIndicators = computed(() => props.message.role === 'assistant' &&
    !props.message.pending && !!props.message.error);
function presentToolCall(call: ToolCallInfo): ToolCallInfo {
    if (!terminalToolIndicators.value || (call.status !== 'loading' && call.status !== 'pending')) return call;
    return { ...call, status: 'error', error: call.error ?? 'The response ended before this tool finished.' };
}
const messageToolCalls = computed(() => terminalToolIndicators.value
    ? props.message.toolCalls?.map(presentToolCall)
    : props.message.toolCalls);
const toolCardMessage = computed<ToolCardMessage>((previous) => {
    const { id, sourceThreadId, toolCards } = props.message;
    if (
        previous?.id === id &&
        previous.sourceThreadId === sourceThreadId &&
        previous.toolCards === toolCards
    )
        return previous;
    return { id, sourceThreadId, toolCards };
});
const inlineTimelineCalls = computed(() => (messageToolCalls.value ?? []).filter(raw => {
    // Internal discovery calls and explicitly deferred plugin cards do
    // not split the surrounding reply's Markdown into invisible blocks.
    const call = toolCallForDisplay(raw);
    if (!call) return false;
    const binding = resolveToolCard(call.name);
    return binding?.placement !== 'end' ||
        (binding.renderWhile !== 'always' && call.status !== 'complete');
}));
const orderedAssistantParts = computed(() => {
    const message = props.message;
    if (message.role !== 'assistant') return [];
    return Array.isArray(message.parts) && message.parts.length ? message.parts
        : assistantMessageParts(message.text, inlineTimelineCalls.value, message.pending);
});
type OrderedAssistantBlock =
    | Extract<UiChatMessagePart, { type: 'text' }>
    | {
          id: string;
          type: 'tools';
          toolCalls: ToolCallInfo[];
      };
const orderedAssistantBlocks = computed<OrderedAssistantBlock[]>(() => {
    const blocks: OrderedAssistantBlock[] = [];
    for (const part of orderedAssistantParts.value) {
        if (part.type === 'text') {
            blocks.push(part);
            continue;
        }
        const previous = blocks.at(-1);
        if (previous?.type === 'tools') {
            previous.toolCalls.push(presentToolCall(part.toolCall));
            continue;
        }
        blocks.push({
            id: `${part.id}:group`,
            type: 'tools',
            toolCalls: [presentToolCall(part.toolCall)],
        });
    }
    return blocks;
});
const hasOrderedAssistantParts = computed(
    () => orderedAssistantParts.value.length > 0
);
const hasOrderedToolParts = computed(
    () => orderedAssistantParts.value.some(part => part.type === 'tool')
);
const lastOrderedTextPartId = computed(
    () =>
        [...orderedAssistantParts.value]
            .reverse()
            .find((part) => part.type === 'text')?.id
);

const messageThumbRef = computed(() => props.message);
const {
    hashList,
    thumbnails,
    pdfMeta,
    maxDisplayedThumbs,
    displayedHashes,
    attachmentNames,
    getAttachmentName,
    getImageName,
    expanded,
    toggleExpanded,
} = useMessageThumbnails(messageThumbRef);

const { assistantMarkdown, processedAssistantMarkdown, currentShikiTheme } =
    useMessageMarkdown(computed(() => props.message));
// Debug watchers removed (can reintroduce with import.meta.dev guards if needed)
// Patch ensureThumb with logs if not already
// NOTE: ensureThumb already defined above; add debug via wrapper pattern not reassignment.
// (Could also inline logs inside original definition; keeping wrapper commented for reference.)
// console.debug('[ChatMessage] debug hook installed for ensureThumb');

// Editing (extracted)
// Wrap message in a shallowRef so if parent swaps the object (stream tail -> finalized),
// editing composable always sees latest.
const messageRef = shallowRef<MessageWithUiState>(props.message);
watch(
    () => props.message,
    (m) => {
        messageRef.value = m;
    }
);
const {
    editing,
    draft,
    saving,
    beginEdit,
    cancelEdit,
    saveEdit: internalSaveEdit,
} = useMessageEditing(messageRef);
// Ensure focus cursor moves to end when entering edit mode (including for tail assistant post-stream)
const editorRoot = ref<HTMLElement | null>(null);
const IS_IOS =
    typeof navigator !== 'undefined' &&
    /iPad|iPhone|iPod/.test(navigator.userAgent || '');
function focusEditorAtEnd() {
    let tries = 0;
    const maxTries = 25; // allow up to ~1.5s (25 * 60ms) for lazy editor mount on iOS
    const attempt = () => {
        const rootEl = editorRoot.value;
        const textarea = rootEl?.querySelector('textarea') || null;
        if (textarea) {
            try {
                // iOS sometimes needs scroll into view before focus sticks
                if (IS_IOS) textarea.scrollIntoView?.({ block: 'center' });
                textarea.focus();
                const setSel = () => {
                    try {
                        const len = textarea!.value.length;
                        textarea!.setSelectionRange(len, len);
                    } catch {}
                };
                // Use both rAF and timeout to satisfy iOS timing quirks
                requestAnimationFrame(setSel);
                setTimeout(setSel, 0);
            } catch {}
        } else if (tries++ < maxTries) {
            setTimeout(attempt, IS_IOS ? 60 : 40);
        }
    };
    attempt();
}
watch(
    () => editing.value,
    (v) => {
        if (v) {
            // nextTick not strictly needed due to retry loop, but helps initial timing
            nextTick(() => focusEditorAtEnd());
        }
    }
);
// Wrap begin/cancel/save to emit lifecycle events for container scroll suppression
function wrappedBeginEdit() {
    const id = props.message.id;
    beginEdit();
    if (editing.value && id) emit('begin-edit', id);
}
const editButton = ref<ComponentPublicInstance | null>(null);

async function wrappedCancelEdit() {
    const id = props.message.id;
    cancelEdit();
    if (id) emit('cancel-edit', id);
    await nextTick();
    const button = editButton.value?.$el;
    if (button instanceof HTMLButtonElement) button.focus();
}
async function saveEdit() {
    const id = props.message.id;
    let outcome: Awaited<ReturnType<typeof internalSaveEdit>>;
    try {
        outcome = await internalSaveEdit();
    } catch (error) {
        // Stay in edit mode so the draft isn't lost; tell the user why.
        toast.add({
            title: 'Edit not saved',
            description: presentError(error, { code: 'ERR_DB_WRITE_FAILED' }).message,
            color: 'error',
            duration: 3000,
        });
        return;
    }
    if (!id || props.message.id !== id || outcome === 'ignored') return;
    // Only a persisted change counts as an edit; empty and unchanged drafts just leave edit mode.
    if (outcome === 'saved') emit('edited', { id, content: draft.value });
    if (outcome === 'cancelled') emit('cancel-edit', id);
    else emit('save-edit', id);
}

// (hashList defined earlier)

// Inline image hydration: replace placeholder <img> src once ready
const contentEl = ref<HTMLElement | null>(null);
async function hydrateInlineImages() {
    // Only hydrate assistant messages (users have inline images stripped).
    if (props.message.role !== 'assistant') return;
    await nextTick();
    const root = contentEl.value;
    if (!root) return;

    // Prefer the new alt-based markers; keep src selectors for backward compatibility
    // with older persisted messages that may still contain invalid src values.
    const images = root.querySelectorAll(
        'img[alt^="file-hash:"], img[src^="file-hash:"], img[src^="blob:file-hash/"]'
    );

    images.forEach((imgEl) => {
        const img = imgEl as HTMLImageElement;
        const src = img.getAttribute('src') || '';
        const alt = img.getAttribute('alt') || '';

        // handle file-hash:uuid in src (legacy/blob) OR in alt (current)
        let hash = '';
        if (src.startsWith('file-hash:') || src.startsWith('blob:file-hash/')) {
            hash = src.replace(/^.*file-hash[:/]/, '');
        } else if (alt.startsWith('file-hash:')) {
            hash = alt.replace('file-hash:', '');
        }

        // Skip if already hydrated (sometimes src changes but base src attr remains?)
        if (img.dataset.hydrated === 'true') return;

        const state = thumbnails[hash];
        if (state?.status === 'ready' && state.url) {
            if (state.width && state.height) {
                img.width = state.width;
                img.height = state.height;
                img.style.aspectRatio = `${state.width} / ${state.height}`;
            }
            img.src = state.url;
            img.dataset.hydrated = 'true';
            img.dataset.fileHash = hash;
            // distinct class for loaded images vs placeholders
            img.classList.remove(
                'or3-img-ph',
                'w-[120px]',
                'h-[120px]',
                'bg-[var(--md-surface-container-lowest)]',
                'opacity-60'
            );
            img.classList.add('retro-inline-image-placeholder', 'inline-block');
        } else if (!img.classList.contains('or3-img-ph')) {
            // Apply placeholder styles while waiting
            img.classList.add(
                'or3-img-ph',
                'retro-inline-image-placeholder',
                'inline-block',
                'w-[120px]',
                'h-[120px]',
                'bg-[var(--md-surface-container-lowest)]',
                'opacity-60'
            );
        }
    });
}
const thumbnailSignature = computed(() =>
    hashList.value
        .map((hash) => {
            const state = thumbnails[hash];
            return state?.status === 'ready'
                ? `${hash}:ready:${state.url ?? ''}`
                : `${hash}:${state?.status ?? 'missing'}`;
        })
        .join('|')
);

// Consolidated hydration + thumbnail readiness effect with throttling
const rafHydrate = useRafFn(
    async () => {
        // run once per frame, then pause until explicitly resumed
        rafHydrate.pause();
        await hydrateInlineImages();
    },
    { immediate: false }
);

// Throttle hydration checks to avoid excessive re-renders during streaming
let lastHydrateCheck = 0;
const HYDRATE_THROTTLE_MS = 200; // Only check every 200ms during streaming
let hydrateTimer: ReturnType<typeof setTimeout> | undefined;
function resumeInlineHydration() {
    clearTimeout(hydrateTimer);
    hydrateTimer = undefined;
    lastHydrateCheck = Date.now();
    rafHydrate.resume();
}
onBeforeUnmount(() => { clearTimeout(hydrateTimer); clearTimeout(copiedTimer); });

watch(
    [
        assistantMarkdown,
        () => props.message.role,
        () => props.message.pending,
        thumbnailSignature,
    ],
    () => {
        if (props.message.role !== 'assistant') return;

        const now = Date.now();
        const isPending = props.message.pending === true;
        const remaining = HYDRATE_THROTTLE_MS - (now - lastHydrateCheck);
        if (isPending && remaining > 0) {
            // Retain a trailing check: thumbnail readiness or the last image
            // placeholder may arrive while the provider is otherwise quiet.
            hydrateTimer ??= setTimeout(resumeInlineHydration, remaining);
            return;
        }
        resumeInlineHydration();
    },
    { immediate: true }
);

onMounted(() => {
    rafHydrate.resume();
});

const { copy: copyToClipboard } = useClipboard({ legacy: true });

function copyMessage() {
    copyToClipboard(props.message.text || '')
        .then(() => {
            // Confirm on the button itself; only a failure needs a toast.
            copied.value = true;
            clearTimeout(copiedTimer);
            copiedTimer = setTimeout(() => { copied.value = false; }, 1500);
        })
        .catch(() => {
            toast.add({
                title: 'Copy failed',
                description: 'Could not copy message to clipboard.',
                color: 'error',
                duration: 2000,
            });
        });
}

function selectAnswerVersion(targetId: string | undefined) {
    const currentId = props.message.answerVersions?.versionId;
    if (!props.revisionDisabled && currentId && targetId) emit('select-answer-version', currentId, targetId);
}

function onRetry() {
    if (!props.canRetry || props.retryDisabled) return;
    const id = props.message.id;
    if (!id) return;
    emit('retry', id);
}

function onContinue() {
    const id = props.message.id;
    if (!id) return;
    emit('continue', id);
}

import { forkThread } from '~/db/branching';

// Branch popover state
const branchMode = ref<'reference' | 'copy'>(policyString('workspaceDefaults.composer.branchMode', 'copy') === 'reference' ? 'reference' : 'copy');

const branchTitle = ref('');
const branching = ref(false);

async function onBranch() {
    if (branching.value || props.message.pending) return;
    branching.value = true;
    const messageId = props.message.id;
    const originThreadId = props.threadId || '';
    const generation = getWorkspaceGeneration();
    if (!messageId) { branching.value = false; return; }
    try {
        // For assistant messages we now allow direct anchoring (captures assistant content in branch).
        const res = await forkThread({
            sourceThreadId: originThreadId,
            anchorMessageId: messageId,
            mode: branchMode.value,
            titleOverride: branchTitle.value || undefined,
        });
        emit('branch', res.thread.id, { originThreadId, anchorMessageId: messageId, generation });
        toast.add({
            title: 'Branched',
            description: `New branch: ${res.thread.title}`,
            color: 'primary',
            duration: 2200,
        });
    } catch (e: unknown) {
        const message =
            presentError(e, { fallbackMessage: 'Error creating branch' }).message;
        toast.add({
            title: 'Branch failed',
            description: message,
            color: 'error',
            duration: 3000,
        });
    } finally {
        branching.value = false;
    }
}

// Extensible message actions (plugin registered)
// Narrow to expected role subset (exclude potential 'system' etc.)
const actionRole: 'user' | 'assistant' =
    props.message.role === 'assistant' ? 'assistant' : 'user';
const registeredActions = useMessageActions({
    role: actionRole,
});
const messageActionContext = () => ({ message: props.message, threadId: props.threadId, compaction: props.compactionAction });
const extraActions = computed(() => registeredActions.value.filter((action) => !action.visible || action.visible(messageActionContext())));

async function runExtraAction(action: ChatMessageAction) {
    try {
        if (action.disabled?.(messageActionContext())) return;
        await action.handler(messageActionContext());
    } catch (e: unknown) {
        const description =
            presentError(e, { fallbackMessage: 'Error running action' }).message;
        try {
            toast.add({
                title: 'Action failed',
                description,
                color: 'error',
                duration: 3000,
            });
        } catch {}
        // eslint-disable-next-line no-console
        console.error('Message action error', action.id, e);
    }
}

const chatMarkdownComponents = { ...streamMarkdownComponents, img: ChatMessageImage };

// Classes applied to <StreamMarkdown> (joined string for TS friendliness)
const streamMdClasses = [
    'w-full min-w-full prose prose-pre:font-mono or3-prose prose-pre:max-w-full prose-pre:overflow-x-auto',
].join(' ');
</script>

<style scoped>
@import '~/assets/css/or3-prose.css';

/* Assistant replies sit on an optional user-chosen panel (Appearance → Colors).
   Themes keep replies transparent; the user's own choice must win over that. */
.chat-assistant-surface {
    -webkit-backdrop-filter: var(--app-assistant-message-backdrop, none);
    backdrop-filter: var(--app-assistant-message-backdrop, none);
}
:global(html[data-assistant-surface] .chat-assistant-surface) {
    background: var(--app-assistant-message-bg) !important;
    border-radius: var(--md-border-radius-large, var(--md-border-radius)) !important;
    padding-block: 0.75rem !important;
}
@media (max-width: 639px) {
    :global(html[data-assistant-surface] .chat-assistant-surface) {
        padding-inline: 0.75rem !important;
    }
}

/* Optional placement (Appearance → Backgrounds): keep action buttons inside the
   message so a background image never sits behind them. Themes otherwise hang
   them below the bubble or across its bottom edge. */
:global(html[data-user-actions-inside] .cm-user) {
    --blank-actions-clearance: 0px;
}
:global(html[data-user-actions-inside] .cm-actions.cm-actions-user),
:global(html[data-assistant-actions-inside] .cm-actions.cm-actions-assistant) {
    position: static !important;
    inset: auto !important;
    transform: none !important;
    width: auto !important;
    max-width: 100% !important;
    padding-block: 0 !important;
}
:global(html[data-user-actions-inside] .cm-actions.cm-actions-user) {
    justify-content: flex-end !important;
    margin: 0.375rem -0.5rem -0.25rem auto !important;
}
:global(html[data-assistant-actions-inside] .cm-actions.cm-actions-assistant) {
    justify-content: flex-start !important;
    margin: 0.5rem 0 0 !important;
}
/* Inside a message the buttons hold their own space, so hover-to-reveal themes
   (Retro on desktop) would leave an empty strip; keep them visible instead. */
:global(html[data-user-actions-inside] .cm-actions-user .cm-action-group),
:global(html[data-assistant-actions-inside] .cm-actions-assistant .cm-action-group) {
    opacity: 1 !important;
}

.line-clamp-6 {
    display: -webkit-box;
    -webkit-line-clamp: 6;
    line-clamp: 6; /* standard property for compatibility */
    -webkit-box-orient: vertical;
    overflow: hidden;
}

/* Attachment bar items */
.attachment-item {
    /* Fits a 20-character file name (already shortened with "…") beside its icon. */
    max-width: min(224px, 100%);
    min-height: 44px;
}

.attachment-thumb {
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
}

.attachment-icon {
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
}

.attachment-name {
    color: inherit;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
}

.attachment-type {
    color: inherit;
}

.attachment-more {
    min-height: 44px;
}

/* Scroll rows clip overflow and assistant replies have no bubble padding, so
   reserve room for the editor's outside focus ring (offset + width). */
.cm-editor-assistant {
    padding-top: calc(var(--app-focus-ring-width, 2px) + 6px);
}

/* Use one transform for desktop positioning. Individual translate utilities
   can survive a mobile transform reset after CSS optimization. */
.cm-actions {
    position: absolute;
    bottom: 0;
    left: 50%;
    transform: translate(-50%, 50%);
    /* Size the desktop strip independently of a short message bubble. */
    width: max-content;
    min-width: 0;
}

.loading-wrapper {
    position: relative;
}

.loading-generating.or3-fade-leave-active {
    position: absolute;
    inset: 0;
    pointer-events: none;
}

.cm-actions {
    transition: opacity var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, var(--ease-out));
}

.cm-actions[data-pending='true'] {
    opacity: 0;
    pointer-events: none;
}

.cm-action-group {
    min-width: 0;
    max-width: 100%;
    flex-wrap: nowrap;
}

.cm-actions-versioned {
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem 0.5rem;
}

.cm-answer-versions {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 0.125rem;
    margin-inline-start: auto;
    color: var(--md-on-surface-variant);
}

.cm-version-count {
    min-inline-size: 3.5ch;
    text-align: center;
    white-space: nowrap;
    font-size: 0.8125rem;
    line-height: 1.25rem;
    font-variant-numeric: tabular-nums;
}

.cm-version-arrow {
    inline-size: 2rem;
    block-size: 2rem;
    justify-content: center;
}

/* Per-reply usage is hidden unless the active theme opts in. */
.cm-usage {
    display: none;
}

@media (width < 768px), (pointer: coarse) {
    .cm-actions {
        position: static;
        transform: none;
        width: auto;
        max-width: 100%;
        justify-content: center;
        align-items: center;
        padding-block: 6px;
        margin-top: 0.75rem;
        margin-inline: auto;
    }

    .cm-action-group {
        flex-wrap: wrap;
        justify-content: center;
        column-gap: 0;
        row-gap: 12px;
        opacity: 1 !important;
    }

    /* Match the layer of theme size utilities; the 44px floor is provided by
       the hit region rather than the painted strip. */
    @layer utilities {
        .cm-action-group :deep(button),
        .cm-version-arrow {
            position: relative;
            height: 32px !important;
            min-height: 32px !important;
            padding: 0 !important;
            flex-shrink: 0;
            margin-inline: 0 !important;
        }

        .cm-action-group :deep(button) {
            width: 44px;
            min-width: 44px;
        }
    }

    .cm-action-group :deep(button::before),
    .cm-version-arrow::before {
        content: '';
        position: absolute;
        top: 50%;
        left: 50%;
        width: 44px;
        height: 44px;
        transform: translate(-50%, -50%);
    }
}

/* A split pane can be phone-sized even in a desktop browser. */
@container chat-pane (width < 768px) {
    .cm-actions {
        position: static;
        transform: none;
        width: auto;
        max-width: 100%;
        justify-content: center;
        align-items: center;
        padding-block: 6px;
        margin-top: 0.75rem;
        margin-inline: auto;
    }

    .cm-action-group {
        flex-wrap: wrap;
        justify-content: center;
        column-gap: 0;
        row-gap: 12px;
        opacity: 1 !important;
    }

    @layer utilities {
        .cm-action-group :deep(button) {
            position: relative;
            width: 44px;
            min-width: 44px;
            height: 32px !important;
            min-height: 32px !important;
            padding: 0 !important;
            flex-shrink: 0;
            margin-inline: 0 !important;
        }
    }

    .cm-action-group :deep(button::before) {
        content: '';
        position: absolute;
        top: 50%;
        left: 50%;
        width: 44px;
        height: 44px;
        transform: translate(-50%, -50%);
    }
}
</style>
