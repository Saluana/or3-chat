<template>
    <div
        :class="[
            `cm-${roleVariant}`,
            'chat-message-container',
            'group',
            props.message.role === 'user' && 'bg-primary text-(--md-on-primary) retro-message-user px-4 w-fit max-w-full self-end ml-auto pb-5 min-w-0',
            props.message.role === 'assistant' && 'bg-(--md-surface)/5 chat-assistant-surface retro-message-assistant w-full min-w-0',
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
                class="text-sm text-error whitespace-pre-wrap break-words"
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
            <div v-if="agent && agentAttachmentNames?.length" class="flex flex-wrap gap-2 mb-2">
                <span v-for="(name, index) in agentAttachmentNames" :key="index"
                    class="inline-flex items-center max-w-full gap-1.5 rounded-lg bg-current/10 px-2 py-1 text-sm">
                    <UIcon name="i-lucide-paperclip" class="size-4 shrink-0" /><span class="truncate">{{ name }}</span>
                </span>
            </div>
            <!-- Attachments bar (above message content) -->
            <!-- Expanded attachments show below the text; an empty bar keeps no gap. -->
            <div
                v-if="props.message.role === 'user' && hashList.length"
                :class="['attachments-bar', { 'mb-3': !expanded }]"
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
                        class="attachment-item flex items-center gap-2.5 pl-1.5 pr-3 py-1.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-current/10 hover:bg-current/15 active:bg-current/20 transition-colors cursor-pointer shadow-sm"
                        @click="toggleExpanded"
                        :aria-label="'View attachment ' + (idx + 1)"
                    >
                        <!-- PDF thumbnail -->
                        <template v-if="pdfMeta[hash]">
                            <div
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-error/15 dark:bg-error/30 rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-[length:var(--md-border-width)] border-error/25 dark:border-error/30"
                            >
                                <span
                                    class="text-[11px] font-bold text-error tracking-wide"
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
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-current/10 rounded-[var(--md-border-radius-small,var(--md-border-radius))] or3-loading-delay animate-pulse"
                            >
                                <span class="text-xs opacity-40">···</span>
                            </div>
                            <div
                                class="attachment-info flex flex-col min-w-0 gap-0.5"
                            >
                                <!-- A known name keeps the chip's width through loading. -->
                                <span
                                    v-if="getImageName(hash, idx)"
                                    class="attachment-name text-[13px] font-medium truncate max-w-[168px] leading-tight"
                                    >{{ getImageName(hash, idx) }}</span
                                >
                                <span
                                    v-else
                                    class="attachment-name text-[13px] font-medium opacity-40 or3-loading-delay"
                                    >Loading…</span
                                >
                            </div>
                        </template>
                        <!-- Error state -->
                        <template v-else>
                            <div
                                class="attachment-icon w-10 h-10 flex items-center justify-center bg-current/10 rounded-[var(--md-border-radius-small,var(--md-border-radius))]"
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
                        class="attachment-more flex items-center justify-center px-4 py-1.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-current/10 hover:bg-current/15 active:bg-current/20 transition-colors cursor-pointer text-[13px] font-medium shadow-sm"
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
                    props.message.role === 'assistant' && assistantContentClass,
                    animatingVersion && 'or3-new-content',
                ]"
                ref="contentEl"
            >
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
                <p
                    v-if="responseNotice && completionNotice !== 'output_limit'"
                    role="status"
                    class="mb-3 text-sm opacity-70"
                >
                    {{ responseNotice }}
                </p>
                <span v-if="props.message.edited" class="block text-xs opacity-60">Edited</span>
                <LoadingGenerating
                    v-if="
                        props.message.pending &&
                        props.message.role === 'assistant' &&
                        !hasContent &&
                        !hasOrderedAssistantParts &&
                        !props.message.reasoning_text
                    "
                    class="loading-generating"
                />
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
                            :id="userTextId"
                            :class="{
                                'line-clamp-6 overflow-hidden':
                                    isUserMessageCollapsed && shouldCollapse,
                            }"
                        >
                            {{ props.message.text }}
                        </div>
                        <button
                            v-if="shouldCollapse"
                            :aria-controls="userTextId"
                            :aria-expanded="!isUserMessageCollapsed"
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
                                :components="CHAT_MARKDOWN_COMPONENTS"
                                :content="processAssistantMarkdown(part.text)"
                                :shiki-theme="currentShikiTheme"
                                :class="[
                                    streamMdClasses,
                                    'cm-markdown-assistant',
                                ]"
                                :allowed-image-prefixes="ALLOWED_IMAGE_PREFIXES"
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
                        :components="CHAT_MARKDOWN_COMPONENTS"
                        :content="processedAssistantMarkdown"
                        :shiki-theme="currentShikiTheme"
                        :class="[streamMdClasses, 'cm-markdown-assistant']"
                        :allowed-image-prefixes="ALLOWED_IMAGE_PREFIXES"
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
                <slot v-if="agent" name="agent-media" />
            </div>
            <!-- Editing surface -->
            <Transition v-if="editor" name="or3-fade" appear @before-leave="makeLeavingInert">
            <div
                v-if="editing"
                :class="['w-full', `cm-editor-${roleVariant}`]"
                ref="editorRoot"
            >
                <LazyChatMessageEditor
                    hydrate-on-interaction="focus"
                    :inert="editor.saving.value"
                    v-model="editor.draft.value"
                    :plain-text="props.message.role === 'user'"
                    :autofocus="true"
                    :focus-delay="120"
                    @submit="saveEdit"
                    @cancel="wrappedCancelEdit"
                />
                <p v-if="props.message.role === 'user'" class="mt-2 text-sm">
                    Save changes only the prompt text. Existing replies and later messages stay the same.
                </p>
                <div v-if="editor.conflict.value" role="alert" class="mt-2 text-sm">
                    This message changed elsewhere. Review the latest version before replacing it.
                    <pre class="max-h-40 overflow-auto whitespace-pre-wrap">{{ editor.conflict.value.content }}</pre>
                    <UButton @click="editor.confirmVersion(); saveEdit()">Save my version</UButton>
                </div>
                <div
                    class="cm-editor-actions flex w-full justify-end gap-2 mt-2"
                >
                    <UButton
                        v-bind="cancelEditButtonProps"
                        :disabled="editor.saving.value"
                        @click="wrappedCancelEdit"
                        >Cancel</UButton
                    >
                    <UButton
                        v-if="!editor.conflict.value"
                        v-bind="saveEditButtonProps"
                        @click="saveEdit"
                        :loading="editor.saving.value"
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
                v-if="!editing && interactive && (!agent || props.message.text)"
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
                <div
                    class="relative inline-flex bg-(--md-surface) rounded-[var(--md-border-radius-small,var(--md-border-radius))] cm-action-group"
                >
                    <button
                        v-bind="copyButtonProps.attrs"
                        title="Copy"
                        aria-label="Copy message"
                        @click="copyMessage"
                    >
                        <span v-if="actionIconClasses?.has(copyButtonProps.icon)" :class="[actionIconClasses.get(copyButtonProps.icon), copyButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="copyButtonProps.icon" :class="copyButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <button
                        v-if="props.canRetry"
                        v-bind="retryButtonProps.attrs"
                        title="Retry"
                        aria-label="Retry message"
                        :disabled="props.retryDisabled || retryButtonProps.attrs.disabled"
                        @click="onRetry"
                    >
                        <span v-if="actionIconClasses?.has(retryButtonProps.icon)" :class="[actionIconClasses.get(retryButtonProps.icon), retryButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="retryButtonProps.icon" :class="retryButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <button
                        v-if="showContinueButton"
                        v-bind="continueButtonProps.attrs"
                        title="Continue"
                        aria-label="Continue generation"
                        :disabled="props.retryDisabled || continueButtonProps.attrs.disabled"
                        @click="onContinue"
                    >
                        <span v-if="actionIconClasses?.has(continueButtonProps.icon)" :class="[actionIconClasses.get(continueButtonProps.icon), continueButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="continueButtonProps.icon" :class="continueButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <button
                        v-if="!agent"
                        v-bind="branchButtonProps.attrs"
                        title="Branch"
                        aria-label="Branch conversation"
                        :disabled="props.message.pending === true || branching || branchButtonProps.attrs.disabled"
                        @click="onBranch"
                    >
                        <span v-if="actionIconClasses?.has(branchButtonProps.icon)" :class="[actionIconClasses.get(branchButtonProps.icon), branchButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="branchButtonProps.icon" :class="branchButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <button
                        v-if="!agent || (props.message.role === 'user' && props.message.text)"
                        ref="editButton"
                        v-bind="editButtonProps.attrs"
                        :title="agent ? 'Edit as new message' : 'Edit'"
                        :aria-label="agent ? 'Edit as new message' : 'Edit message'"
                        :disabled="props.message.pending === true || editButtonProps.attrs.disabled"
                        @click="agent ? emit('reuse-text', props.message.text) : wrappedBeginEdit()"
                    >
                        <span v-if="actionIconClasses?.has(editButtonProps.icon)" :class="[actionIconClasses.get(editButtonProps.icon), editButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="editButtonProps.icon" :class="editButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <button
                        v-if="!agent && canRememberProjectMemory"
                        v-bind="pluginActionButtonProps.attrs"
                        title="Remember for this project"
                        aria-label="Remember for this project"
                        @click="projectMessageContext?.startRemember()"
                    >
                        <span v-if="actionIconClasses?.has(saveMemoryIcon)" :class="[actionIconClasses.get(saveMemoryIcon), pluginActionButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="saveMemoryIcon" :class="pluginActionButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <!-- Dynamically registered plugin actions -->
                    <button
                        v-for="action in extraActions"
                        :key="action.id"
                        v-bind="pluginActionButtonProps.attrs"
                        :title="
                            action.disabledReason?.(
                                messageActionContext()
                            ) || action.tooltip
                        "
                        :aria-label="action.tooltip || action.id"
                        :disabled="
                            action.disabled?.(messageActionContext()) || pluginActionButtonProps.attrs.disabled
                        "
                        @click="() => runExtraAction(action)"
                    >
                        <span v-if="action.icon && actionIconClasses?.has(action.icon)" :class="[actionIconClasses.get(action.icon), pluginActionButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else-if="action.icon" :name="action.icon" :class="pluginActionButtonProps.iconClass" aria-hidden="true" />
                    </button>
                </div>
                <UTooltip
                    v-if="usageLabel && usageActivated"
                    v-model:open="usageOpen"
                    :delay-duration="USAGE_HOVER_DELAY"
                    :disable-closing-trigger="true"
                    portal
                    :ui="{ content: USAGE_TOOLTIP_CONTENT }"
                >
                    <span
                        ref="usageTrigger"
                        class="cm-usage"
                        role="note"
                        tabindex="0"
                        data-testid="message-usage"
                        :aria-label="usageLabel.description"
                        @pointerdown="onUsagePointerDown"
                        @pointercancel="usageOpenAtTouch = undefined"
                        @pointerleave="cancelUsageHover"
                        @click="onUsageClick"
                        @keydown.enter.space.prevent="toggleUsage"
                    >
                        <span
                            v-if="actionIconClasses?.has(usageIcon)"
                            :class="actionIconClasses.get(usageIcon)"
                            class="cm-usage-icon"
                            aria-hidden="true"
                        />
                        <UIcon
                            v-else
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
                <span
                    v-else-if="usageLabel"
                    class="cm-usage"
                    role="note"
                    tabindex="0"
                    data-testid="message-usage"
                    :aria-label="usageLabel.description"
                    @pointerenter="onUsagePointerEnter"
                    @pointerleave="cancelUsageHover"
                    @focusin="onUsageFocus"
                    @pointerdown="onUsagePointerDown"
                    @pointercancel="usageOpenAtTouch = undefined"
                    @click="onUsageClick"
                    @keydown.enter.space.prevent="toggleUsage"
                >
                    <span
                        v-if="actionIconClasses?.has(usageIcon)"
                        :class="actionIconClasses.get(usageIcon)"
                        class="cm-usage-icon"
                        aria-hidden="true"
                    />
                    <UIcon v-else :name="usageIcon" class="cm-usage-icon" aria-hidden="true" />{{ usageLabel.text }}</span
                >
                <div v-if="props.message.answerVersions" :ref="bindAnswerVersions" class="cm-answer-versions" role="group" aria-label="Answer versions">
                    <button
                        v-bind="versionButtonProps.attrs"
                        class="cm-version-arrow"
                        aria-label="Previous answer version"
                        :disabled="props.revisionDisabled || !props.message.answerVersions.previousId || versionButtonProps.attrs.disabled"
                        @click="selectAnswerVersion(props.message.answerVersions.previousId)"
                    >
                        <span v-if="actionIconClasses?.has(previousIcon)" :class="[actionIconClasses.get(previousIcon), versionButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="previousIcon" :class="versionButtonProps.iconClass" aria-hidden="true" />
                    </button>
                    <span class="cm-version-count" aria-live="polite">
                        {{ props.message.answerVersions.position }} / {{ props.message.answerVersions.total }}
                    </span>
                    <button
                        v-bind="versionButtonProps.attrs"
                        class="cm-version-arrow"
                        aria-label="Next answer version"
                        :disabled="props.revisionDisabled || !props.message.answerVersions.nextId || versionButtonProps.attrs.disabled"
                        @click="selectAnswerVersion(props.message.answerVersions.nextId)"
                    >
                        <span v-if="actionIconClasses?.has(nextIcon)" :class="[actionIconClasses.get(nextIcon), versionButtonProps.iconClass]" aria-hidden="true" />
                        <UIcon v-else :name="nextIcon" :class="versionButtonProps.iconClass" aria-hidden="true" />
                    </button>
                </div>
            </div>
        </template>
        <ProjectMessageContext
            v-if="chatProjectId"
            ref="projectMessageContext"
            :thread-id="props.threadId"
            :message-id="props.message.id"
            :text="props.message.text"
        />
        <ThreadChildLinks
            v-if="showThreadChildLinks"
            :thread-id="props.threadId"
            :message-id="props.message.id"
            :tool-result-message-ids="props.message.toolResultMessageIds"
            @navigate="emit('view-related-thread', $event)"
        />
    </div>
</template>

<script lang="ts">
import { prefetchMarkdownAndCode, StreamMarkdown, streamMarkdownComponents } from '~/utils/stream-markdown';
import { processAssistantMarkdown } from '~/composables/chat/useMessageMarkdown';
import { assistantMessageParts } from '~/utils/chat/assistant-message-parts';
import { toolCallForDisplay } from '~/utils/chat/tool-routing';
import { resolveToolCard } from '~/composables/chat/tool-cards';
import type { ToolCallInfo, UiChatMessage } from '~/utils/chat/uiMessages';
import ChatMessageImage from './ChatMessageImage.vue';

const ALLOWED_IMAGE_PREFIXES = ['data:image/', 'blob:'];
const CHAT_MARKDOWN_COMPONENTS = { ...streamMarkdownComponents, img: ChatMessageImage };
const CHAT_MARKDOWN_PREFETCH_OPTIONS = {
    allowedImagePrefixes: ALLOWED_IMAGE_PREFIXES,
    components: CHAT_MARKDOWN_COMPONENTS,
    codeBlockShowLineNumbers: true,
    codeBlockSelectable: true,
};
const EMPTY_ARRAY = [] as const;

function endedToolCall(call: ToolCallInfo): ToolCallInfo {
    if (call.status !== 'loading' && call.status !== 'pending') return call;
    return { ...call, status: 'error', error: call.error ?? 'The response ended before this tool finished.' };
}

function orderedParts(message: UiChatMessage, calls: ToolCallInfo[] | undefined) {
    if (message.role !== 'assistant') return EMPTY_ARRAY;
    if (Array.isArray(message.parts) && message.parts.length) return message.parts;
    if (!calls?.length) return EMPTY_ARRAY;

    // Internal discovery and deferred cards must not split the reply's Markdown.
    const inlineCalls = calls.filter(raw => {
        const call = toolCallForDisplay(raw);
        if (!call) return false;
        const binding = resolveToolCard(call.name);
        return binding?.placement !== 'end' ||
            (binding.renderWhile !== 'always' && call.status !== 'complete');
    });
    return assistantMessageParts(message.text, inlineCalls, message.pending);
}

export async function prefetchChatMessageMarkdown(message: UiChatMessage, shikiTheme: string) {
    const prefetch = (text: string) => prefetchMarkdownAndCode(
        processAssistantMarkdown(text), shikiTheme, CHAT_MARKDOWN_PREFETCH_OPTIONS,
    );
    const calls = message.error ? message.toolCalls?.map(endedToolCall) : message.toolCalls;
    const parts = orderedParts(message, calls);
    if (parts.length) {
        for (const part of parts) {
            if (part.type === 'text' && part.text) await prefetch(part.text);
        }
    } else if (message.text) {
        await prefetch(message.text);
    }
}

async function copyToClipboard(text: string): Promise<void> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return;
        }
    } catch {
        // WebViews and insecure contexts may require the selection-based API.
    }
    const focused = document.activeElement;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none;';
    document.body.append(textarea);
    try {
        textarea.focus({ preventScroll: true });
        textarea.select();
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
    } finally {
        textarea.remove();
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
}
</script>

<script setup lang="ts">
import { policyString } from '~~/shared/config/operator-policy';
import ChatToolBlock from './tool-cards/ChatToolBlock.vue';
import ChatToolCardsEnd from './tool-cards/ChatToolCardsEnd.vue';
import ThreadChildLinks from './ThreadChildLinks.vue';
import {
    computed,
    getCurrentScope,
    inject,
    ref,
    shallowRef,
    toRef,
    watch,
    nextTick,
    onBeforeUnmount,
    useId,
} from 'vue';
import LoadingGenerating from './LoadingGenerating.vue';
import { disclosureMotionDuration, makeLeavingInert } from '~/utils/motion';
import MessageAttachmentsGallery from './MessageAttachmentsGallery.vue';
import { useToast } from '#imports';
import { normalizeError, presentError } from '~~/shared/errors';
import { forkThread } from '~/db/branching';
import { getWorkspaceGeneration } from '~/db/client';
import type { UiChatMessagePart } from '~/utils/chat/uiMessages';
import type { ChatMessageAction } from '~/composables/chat/useMessageActions';
import ReasoningAccordion from './ReasoningAccordion.vue';
import { chatMessageViewKey, useChatMessageSharedTheme } from '~/composables/chat/useChatMessageSharedTheme';
import { useChatProjectOwner } from '~/composables/projects/useChatProjectOwner';
import { useChatBranchAnchors } from '~/composables/projects/useChatBranchAnchors';
import { useMessageThumbnails } from '~/composables/chat/useMessageThumbnails';
import { useMessageMarkdown } from '~/composables/chat/useMessageMarkdown';
import { useMessageEditing } from '~/composables/chat/useMessageEditing';
import ProjectMessageContext from '~/components/projects/ProjectMessageContext.vue';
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
        agent?: boolean;
        agentAttachmentNames?: string[];
        canRetry?: boolean;
        retryDisabled?: boolean;
        revisionDisabled?: boolean;
        compactionAction?: { start: (anchorMessageId?: string) => Promise<void>; blockedReason?: string };
        historyRetrievalAvailable?: boolean;
    }>(),
    { interactive: true },
);
const rowScope = getCurrentScope()!;
const messageView = inject(chatMessageViewKey, undefined);
const actionIconClasses = messageView?.actionIconClasses;
const toast = messageView?.toast ?? useToast();
const completionNotice = computed(() => readAiCompletionNotice(props.message.error));
const responseNotice = computed(() => {
    if (!props.message.error || props.message.pending || props.message.role !== 'assistant') return null;
    if (props.message.error === 'stream_interrupted' && hasContent.value) {
        return 'Response interrupted. Choose Continue to pick up where it stopped' +
            (props.canRetry ? ' or Retry for a new response.' : '.');
    }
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
let observingVersions = false;
function bindAnswerVersions(element: unknown) {
    if (!element || observingVersions) return;
    observingVersions = true;
    rowScope.run(() => watch(() => props.message.answerVersions?.versionId, (next, previous) => {
        if (!next || !previous) return;
        const duration = disclosureMotionDuration();
        if (!duration) return;
        clearTimeout(versionTimer);
        animatingVersion.value = true;
        versionTimer = setTimeout(() => { animatingVersion.value = false; }, duration + 34);
    }));
}

const responseError = computed(() => {
    const { error, errorEnvelope, pending, role } = props.message;
    if (!error || pending || role !== 'assistant') return null;
    if (responseNotice.value) {
        if (error !== 'stream_interrupted' || !errorEnvelope) return null;
        const failure = normalizeError(errorEnvelope);
        if (failure.code === 'ERR_STREAM_FAILURE') return null;
        return presentError(failure).message;
    }
    return presentError(errorEnvelope ?? error, { code: 'ERR_STREAM_FAILURE' }).message;
});
const projectMessageContext = ref<InstanceType<typeof ProjectMessageContext>>();
const customMessageRenderer = computed(
    () => props.agent ? null : resolveMessageRenderer(props.message)?.component ?? null
);
const workflowFallbackError = computed(() =>
    props.message.workflowState?.nodeStates
        ? Object.values(props.message.workflowState.nodeStates).find((node) => node.status === 'error' && node.error)?.error ?? null
        : null
);
const emit = defineEmits<{
    (e: 'reuse-text', text: string): void;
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

const chatProjectId = useChatProjectOwner(() => props.threadId);
const canRememberProjectMemory = computed(
    () => Boolean(!props.message.pending && props.message.id && props.message.text && chatProjectId.value)
);
const branchAnchors = useChatBranchAnchors();
const showThreadChildLinks = computed(() => {
    if (!props.message.id || props.message.pending) return false;
    if (!branchAnchors) return true;
    if (branchAnchors.threadId() !== props.threadId) return false;
    const anchors = branchAnchors.anchors.value;
    return anchors === null || anchors.has(props.message.id) ||
        props.message.toolResultMessageIds?.some((id) => anchors.has(id));
});

const {
    warningIcon,
    usageIcon,
    saveMemoryIcon,
    previousIcon,
    nextIcon,
    baseCopyButtonProps,
    copiedButtonProps,
    retryButtonProps,
    continueButtonProps,
    branchButtonProps,
    editButtonProps,
    pluginActionButtonProps,
    versionButtonProps,
    saveEditButtonProps,
    cancelEditButtonProps,
    userContainerOverrides,
    assistantContainerOverrides,
    userActions,
    assistantActions,
} = useChatMessageSharedTheme();

const copied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const copyButtonProps = computed(() =>
    copied.value ? copiedButtonProps.value : baseCopyButtonProps.value
);

const messageContainerProps = computed(() =>
    props.message.role === 'user'
        ? userContainerOverrides.value
        : assistantContainerOverrides.value
);

const roleVariant = computed<'user' | 'assistant'>(() =>
    props.message.role === 'user' ? 'user' : 'assistant'
);

const showContinueButton = computed(
    () =>
        Boolean(props.message.error) &&
        !props.message.pending &&
        props.message.role === 'assistant' &&
        (!completionNotice.value || completionNotice.value === 'output_limit') &&
        hasContent.value
);

// The usage tooltip is a themed card (surface, border, elevation) rather than the
// inverted dark pill, so it reads well in light and dark (dark lifts the card, as
// its shadow is invisible there).
const USAGE_TOOLTIP_CONTENT =
    'p-0 ring-0 rounded-[var(--md-border-radius,10px)] border-[length:var(--md-border-width,1px)] border-[color:var(--md-border-color)] bg-(--md-surface) dark:bg-(--md-surface-container) text-(--md-on-surface) shadow-[var(--app-elevation-high,0_8px_24px_rgb(0_0_0/0.12))]';

// Tooltips never open for touch, so a tap toggles the usage card instead. The
// state is read at pointerdown: a tap outside the open card dismisses it first.
const usageActivated = ref(false);
const usageOpen = ref(false);
const usageTrigger = shallowRef<HTMLElement | null>(null);
const USAGE_HOVER_DELAY = 300;
let usageHoverTimer: ReturnType<typeof setTimeout> | undefined;
let usageOpenAtTouch: boolean | undefined;
function onUsagePointerEnter(event: PointerEvent) {
    if (event.pointerType !== 'mouse') return;
    usageActivated.value = true;
    // The first pointer move can happen before Reka attaches its listeners.
    usageHoverTimer = setTimeout(() => {
        if (usageTrigger.value?.matches(':hover')) usageOpen.value = true;
    }, USAGE_HOVER_DELAY);
}
async function onUsageFocus(event: FocusEvent) {
    if (usageActivated.value || usageOpenAtTouch !== undefined ||
        !(event.target as HTMLElement | null)?.matches?.(':focus-visible')) return;
    usageActivated.value = true;
    await nextTick();
    usageTrigger.value?.focus({ preventScroll: true });
    usageOpen.value = true;
}
function onUsagePointerDown(event: PointerEvent) {
    cancelUsageHover();
    usageOpenAtTouch = event.pointerType === 'mouse' ? undefined : usageOpen.value;
}
function cancelUsageHover() {
    clearTimeout(usageHoverTimer);
}
function toggleUsage() {
    usageActivated.value = true;
    usageOpen.value = !usageOpen.value;
}
function onUsageClick(event: MouseEvent) {
    if (usageOpenAtTouch !== undefined) {
        usageActivated.value = true;
        usageOpen.value = !usageOpenAtTouch;
    } else if (event.detail === 0) {
        toggleUsage();
    }
    usageOpenAtTouch = undefined;
}

// Per-reply tokens and cost; themes opt in by displaying `.cm-usage`.
const usageLabel = computed(() =>
    props.message.usage && !props.message.pending && props.message.role === 'assistant'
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
const userTextId = useId();
const isUserMessageCollapsed = ref(true);
const shouldCollapse = computed(() => {
    if (props.message.role !== 'user') return false;
    const lines = (props.message.text || '').split('\n').length;
    return lines > 6 || props.message.text.length > 480;
});

function toggleUserMessage() {
    isUserMessageCollapsed.value = !isUserMessageCollapsed.value;
}

const assistantContentClass = 'prose max-w-none dark:text-white/95 dark:prose-headings:text-white/95! w-full leading-[1.5] prose-p:leading-normal prose-li:leading-normal prose-li:my-1 prose-ol:pl-5 prose-ul:pl-5 prose-headings:leading-tight prose-strong:font-semibold prose-h1:text-[28px] prose-pre:bg-[var(--md-surface-container)]/80 prose-pre:border-[length:var(--md-border-width-subtle,var(--md-border-width))] prose-pre:border-[color:var(--md-border-color)] prose-pre:text-[var(--md-on-surface)] prose-code:text-[var(--md-on-surface)] prose-code:font-[inherit] prose-pre:font-[inherit] prose-h2:text-[24px] prose-h3:text-[20px] p-1 sm:px-5 sm:pb-5 sm:pt-2';

// Detect if assistant message currently has any textual content yet
const hasContent = computed(() => (props.message.text || '').trim().length > 0);
const terminalToolIndicators = computed(() => props.message.role === 'assistant' &&
    !props.message.pending && !!props.message.error);
function presentToolCall(call: ToolCallInfo): ToolCallInfo {
    return terminalToolIndicators.value ? endedToolCall(call) : call;
}
const messageToolCalls = computed(() => terminalToolIndicators.value
    ? props.message.toolCalls?.map(endedToolCall)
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
const orderedAssistantParts = computed(() => orderedParts(props.message, messageToolCalls.value));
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

const messageRef = toRef(() => props.message);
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
} = useMessageThumbnails(messageRef);

const { assistantMarkdown, processedAssistantMarkdown, currentShikiTheme } =
    useMessageMarkdown(messageRef);

const editor = shallowRef<ReturnType<typeof useMessageEditing>>();
const editing = computed(() => editor.value?.editing.value ?? false);
// Ensure focus cursor moves to end when entering edit mode (including for tail assistant post-stream)
const editorRoot = ref<HTMLElement | null>(null);
// MessageEditor flushes its 200 ms model debounce on blur. Drain it before
// the unload guard runs or the row is removed from the virtual list.
function flushFocusedEdit() {
    const active = document.activeElement;
    if (active instanceof HTMLElement && editorRoot.value?.contains(active)) active.blur();
}

function createEditor() {
    const instance = useMessageEditing(messageRef, () => props.threadId);
    watch(instance.editing, (active, _, cleanup) => {
        if (!active) return;
        window.addEventListener('beforeunload', flushFocusedEdit, true);
        window.addEventListener('pagehide', flushFocusedEdit);
        cleanup(() => {
            window.removeEventListener('beforeunload', flushFocusedEdit, true);
            window.removeEventListener('pagehide', flushFocusedEdit);
        });
    }, { flush: 'sync' });
    return instance;
}

// Wrap begin/cancel/save to emit lifecycle events for container scroll suppression
function wrappedBeginEdit() {
    const id = props.message.id;
    const instance = editor.value ??= rowScope.run(createEditor)!;
    instance.beginEdit();
    if (!instance.editing.value) return;
    if (id) emit('begin-edit', id);
}
const editButton = ref<HTMLButtonElement | null>(null);

async function wrappedCancelEdit() {
    const id = props.message.id;
    editor.value?.cancelEdit();
    if (id) emit('cancel-edit', id);
    await nextTick();
    editButton.value?.focus();
}
async function saveEdit() {
    const instance = editor.value;
    if (!instance || instance.conflict.value) return;
    const id = props.message.id;
    let outcome: Awaited<ReturnType<typeof instance.saveEdit>>;
    try {
        outcome = await instance.saveEdit();
    } catch (error) {
        if (instance.conflict.value) return;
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
    if (outcome === 'saved') emit('edited', { id, content: instance.draft.value });
    if (outcome === 'cancelled') emit('cancel-edit', id);
    else emit('save-edit', id);
}

// (hashList defined earlier)

// Inline image hydration: replace placeholder <img> src once ready
const contentEl = ref<HTMLElement | null>(null);
const needsInlineHydration = computed(() => props.message.role === 'assistant' &&
    (props.message.text?.includes('file-hash:') || hashList.value.length > 0));
/** Give an inline image its real box. Without a saved size it stays a compact tile. */
function sizeInlineImage(img: HTMLImageElement, width?: number, height?: number) {
    if (width && height) {
        img.width = width;
        img.height = height;
        img.style.aspectRatio = `${width} / ${height}`;
    } else {
        img.removeAttribute('width');
        img.removeAttribute('height');
        img.style.aspectRatio = '';
    }
}
function hydrateInlineImages() {
    if (!needsInlineHydration.value) return;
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
            if (state.width && state.height) sizeInlineImage(img, state.width, state.height);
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
        } else {
            // Hold the final box while the bytes load, so a remounted row
            // doesn't collapse and grow again as it scrolls into view.
            const loading = state?.status === 'loading' ? state : undefined;
            const sized = !!loading?.width && !!loading.height;
            sizeInlineImage(img, loading?.width, loading?.height);
            img.classList.add(
                'or3-img-ph',
                'retro-inline-image-placeholder',
                'inline-block',
                'bg-[var(--md-surface-container-lowest)]',
                'opacity-60'
            );
            img.classList.toggle('w-[120px]', !sized);
            img.classList.toggle('h-[120px]', !sized);
        }
    });
}
const thumbnailSignature = computed(() =>
    hashList.value
        .map((hash) => {
            const state = thumbnails[hash];
            if (state?.status === 'ready') return `${hash}:ready:${state.url ?? ''}`;
            const size = state?.status === 'loading' ? `:${state.width ?? ''}x${state.height ?? ''}` : '';
            return `${hash}:${state?.status ?? 'missing'}${size}`;
        })
        .join('|')
);

// Throttle hydration checks to avoid excessive re-renders during streaming
let lastHydrateCheck = 0;
const HYDRATE_THROTTLE_MS = 200; // Only check every 200ms during streaming
let hydrateTimer: ReturnType<typeof setTimeout> | undefined;
let hydrateFrame: number | undefined;
function resumeInlineHydration() {
    clearTimeout(hydrateTimer);
    hydrateTimer = undefined;
    if (!needsInlineHydration.value || hydrateFrame !== undefined || typeof requestAnimationFrame !== 'function') return;
    lastHydrateCheck = Date.now();
    hydrateFrame = requestAnimationFrame(() => {
        hydrateFrame = undefined;
        hydrateInlineImages();
    });
}
onBeforeUnmount(() => {
    if (editing.value) flushFocusedEdit();
    if (hydrateFrame !== undefined) cancelAnimationFrame(hydrateFrame);
    clearTimeout(hydrateTimer);
    clearTimeout(copiedTimer);
    clearTimeout(versionTimer);
    cancelUsageHover();
});

watch(
    [
        () => needsInlineHydration.value ? assistantMarkdown.value : undefined,
        () => needsInlineHydration.value ? props.message.pending : undefined,
        () => needsInlineHydration.value ? thumbnailSignature.value : undefined,
        contentEl,
    ],
    () => {
        if (!needsInlineHydration.value || !contentEl.value) return;

        const now = Date.now();
        const isPending = props.message.pending === true;
        const remaining = HYDRATE_THROTTLE_MS - (now - lastHydrateCheck);
        if (isPending && remaining > 0) {
            // Retain a trailing check: thumbnail readiness or the last image
            // placeholder may arrive while the provider is otherwise quiet.
            hydrateTimer ??= setTimeout(resumeInlineHydration, remaining);
            return;
        }
        // Size saved images before the row's first paint and measurement.
        if (!isPending) hydrateInlineImages();
        resumeInlineHydration();
    },
    { flush: 'post' }
);

function copyMessage() {
    copyToClipboard(props.message.text ?? '')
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

// Branch popover state
const branchMode = ref<'reference' | 'copy'>(policyString('workspaceDefaults.composer.branchMode', 'copy') === 'reference' ? 'reference' : 'copy');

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

const messageActionContext = () => ({ message: props.message, threadId: props.threadId, compaction: props.compactionAction });
const extraActions = computed(() => {
    if (props.agent) return [];
    const actions = props.message.role === 'assistant' ? assistantActions.value : userActions.value;
    if (!actions.length) return actions;
    const context = messageActionContext();
    return actions.filter((action) => !action.visible || action.visible(context));
});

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
    visibility: hidden;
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

    /* Compact themes keep narrower buttons. Extend their hit regions
       vertically without covering a neighboring action such as Retry. */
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
        width: min(100%, 44px);
        height: 44px;
        transform: translate(-50%, -50%);
    }

    .cm-version-arrow::before {
        width: 44px;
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
        width: min(100%, 44px);
        height: 44px;
        transform: translate(-50%, -50%);
    }

    .cm-version-arrow::before {
        width: 44px;
    }
}
</style>
