<template>
    <ChatComposerShell
        data-chat-input
        ref="composerShell"
        size="sm"
        :class="[
            dragging
                ? 'border-primary bg-primary/10'
                : 'hover:border-(--md-primary) focus-within:border-(--md-primary)',
            loading ? 'opacity-90 pointer-events-auto' : '',
            {
                'chat-input-main--multiline': agentMode || editorMultiline,
                'chat-input-main--agent': agentMode,
                'chat-input-main--has-attachments': uploadedImages.length > 0 || largeTextBlocks.length > 0 || attachmentTrayCollapsing,
                'chat-input-main--has-compat': hasWarnings,
                'chat-input-main--extra-action': showTouchQuote,
            },
            mainContainerProps?.class || '',
        ]"
        :data-theme-target="mainContainerProps?.['data-theme-target']"
        :data-theme-matches="mainContainerProps?.['data-theme-matches']"
        @click="handleContainerClick"
    >
        <AgentCommandMenu v-if="agentCommands?.length"
            ref="commandMenu" :key="props.threadId" :commands="agentCommands" :agent="agentLabel"
            :focused="commandFocused" :text="promptText" @choose="insertAgentCommand" />
        <Teleport v-if="queuedItems.length && noticesTarget" :to="noticesTarget">
            <ChatQueuedMessages class="agent-notice"
                :items="queuedItems" :editing="queueEditor?.id" :busy="chatQueue.editingElsewhere.value"
                :send-now="canQueue && !sendBusy && !queueEditor" :disable-send="!!streaming || sendBusy || !!queueEditor"
                :is-changing="id => !!queueEditor && queueEditor.id !== id"
                @send="sendQueuedMessage" @edit="chatQueue.edit" @remove="removeQueued">
                <template #editor>
                    <ChatQueuedEditor v-if="queueEditor" :key="queueEditor.id" :item="queueEditor"
                        :focus="!queueEditor.resumed" @draft="chatQueue.updateEdit" @finish="chatQueue.finishEdit" />
                </template>
            </ChatQueuedMessages>
        </Teleport>
        <PassageQuoteQueue :model-value="quotes" :added-id="addedQuoteId" @update:model-value="updateQuotes" />
        <Teleport to="body">
            <template v-if="quoteAnchor && !touchQuote && !alreadyQuoted">
                <div v-if="editingQuote && passage" class="passage-popover passage-popover--reply or3-new-content" data-quote-control
                    :style="quotePopoverStyle" @click.stop>
                    <blockquote class="passage-excerpt">{{ passage.text }}</blockquote>
                    <form class="passage-reply" @submit.prevent.stop="queuePassage">
                        <input ref="quoteCommentInput" v-model="quoteComment" aria-label="Optional quote reply"
                            placeholder="Add a reply…" />
                        <button type="submit" aria-label="Add to draft" title="Add to draft">
                            <UIcon :name="iconAddToDraft" aria-hidden="true" />
                        </button>
                    </form>
                </div>
                <button v-else type="button" class="passage-popover passage-trigger" data-quote-control
                    :style="quotePopoverStyle" @pointerdown.prevent @click.stop="openQuote">
                    Quote
                </button>
            </template>
        </Teleport>
        <!-- Sign-in callbacks must run even while the warning popover is closed. -->
        <ConnectorReadRecovery v-if="!agentMode && props.threadId && runtimeConfig.public.ssrAuthEnabled === true"
            ref="recovery" :target="recoveryTarget" :thread-id="props.threadId" :loading="loading"
            :flush-draft="flushConnectorRecoveryDraft" @recovered="emit('connector-read-recovered', $event)" />
        <Teleport v-if="agentMode" :to="noticesTarget" :disabled="!noticesTarget">
            <div v-if="agentComposer.working.value && hasSendableDraft && !agentBlocked &&
                agentComposer.binding.value?.capabilities.steering && !agentComposer.queue.value.length &&
                !promptText.trimStart().startsWith('/') && !agentComposer.approvals.value.length"
                class="agent-notice flex flex-wrap items-center justify-between gap-2 text-[0.8125rem]" @click.stop>
                <span class="text-(--md-on-surface-variant)">Send after this reply</span>
                <UButton type="button" size="sm" color="neutral" variant="soft"
                    @click="sendToAgent(undefined, false, true)">Add to current reply</UButton>
            </div>
            <AgentComposerNotices :controller="agentComposer" @confirm="sendToAgent(undefined, true)" />
        </Teleport>
        <input v-if="agentMode" ref="agentFileInput" type="file" multiple class="hidden" tabindex="-1" aria-hidden="true"
            :accept="agentComposer.fileTypes.value" data-agent-file-input @change="onAgentFiles" />
        <ChatComposerLayout>
            <template #editor>
                <div class="relative">
                    <div
                        ref="editorContainer"
                        @focusin="commandFocused = true" @focusout="commandFocused = false"
                        @keydown.capture="commandMenu?.keydown($event)"
                        class="chat-input-editor-container w-full overflow-y-auto wrap-anywhere min-h-4 md:min-h-12"
                        :class="editorProps?.class || ''"
                        :data-overflow-top="editorOverflowTop || undefined"
                        @scroll.passive="updateEditorOverflow"
                        :data-theme-target="editorProps?.['data-theme-target']"
                        :data-theme-matches="editorProps?.['data-theme-matches']"
                    >
                        <!-- TipTap Editor (lazy loaded on interaction or idle) -->
                        <component
                            :is="EditorContentComponent"
                            v-if="editor && EditorContentComponent"
                            class="chat-input-editor prosemirror-host"
                            :editor="(editor as any)"
                            :data-theme-target="editorProps?.['data-theme-target']"
                            :data-theme-matches="
                                editorProps?.['data-theme-matches']
                            "
                        />
                        <!-- Keep the exact same themed line box and interactive textbox while TipTap loads lazily. -->
                        <div v-else class="chat-input-editor prosemirror-host">
                            <div
                                ref="fallbackEditorRef"
                                class="tiptap ProseMirror"
                                :role="composerMounted ? 'textbox' : undefined"
                                :aria-label="composerMounted ? 'Message input' : undefined"
                                :aria-multiline="composerMounted ? 'true' : undefined"
                                :contenteditable="composerMounted && !readOnly ? 'true' : undefined"
                                @focus="onFallbackFocus"
                                @blur="pendingFocusAfterInit = false"
                                @pointerdown="onFallbackInteract"
                                @compositionstart="onFallbackComposition"
                                @compositionend="onFallbackComposition"
                                @input="onFallbackInput"
                                @keydown="onFallbackKeydown"
                                @paste="onFallbackPaste"
                            >
                                <p :class="{ 'is-editor-empty': !promptText }" :data-placeholder="composerPlaceholder"><br /></p>
                            </div>
                        </div>
                    </div>
                </div>
            </template>
            <template #tools>
                <!-- Attachment Button -->
                <div class="chat-input-attachment-btn relative shrink-0">
                    <UButton
                        v-bind="attachButtonProps"
                        @click="triggerFileInput"
                        type="button"
                        aria-label="Add attachments"
                        :disabled="loading && !canQueue"
                    >
                        <UIcon :name="iconAttach" class="w-4 h-4" />
                    </UButton>
                </div>
                <!-- Settings Button -->
                <div class="chat-input-settings-btn relative shrink-0">
                    <ClientOnly>
                        <ResponsiveSettingsSurface
                            v-if="settingsSurfaceActivated || chatSettingsOpen"
                            v-model:open="chatSettingsOpen"
                            :mobile="isMobile"
                            :fit-content="agentMode"
                            :title="agentMode ? 'Agent settings' : 'Chat settings'"
                            :description="agentMode ? 'Connection and notifications for this agent.' : 'Manage the model, memory, and preferences for this chat.'"
                            popover-class="chat-input-settings-popover"
                        >
                            <UButton
                                v-bind="settingsButtonProps"
                                label="Open"
                                type="button"
                                :aria-label="agentMode ? 'Agent settings' : 'Settings'"
                                @pointerenter="warmChatSettings"
                                @pointerdown="warmChatSettings"
                                @focus="warmChatSettings"
                            >
                                <UIcon
                                    :name="iconModelSettings"
                                    class="w-4 h-4"
                                />
                            </UButton>
                            <template #content>
                                <ChatSettingsPopover
                                    :key="props.paneId"
                                    :restore-version="restoreSavedVersion"
                                    :sheet="isMobile"
                                    :container-width="containerWidth"
                                    :loading="loading"
                                    :streaming="streaming"
                                    :thinking-supported="modelSupportsThinking"
                                    :reasoning-efforts="
                                        modelReasoningEfforts
                                    "
                                    :reasoning-default-effort="
                                        modelDefaultReasoningEffort
                                    "
                                    :thread-id="props.threadId"
                                    :focus-connector="settingsConnectorId"
                                    @connector-starter="requestConnectorStarter"
                                    :context-state="contextPreview.state.value"
                                    :compaction-state="props.compactionState"
                                    :compaction-blocked-reason="props.compactionBlockedReason"
                                    @compact="compactFromSettings"
                                    @cancel-compaction="emit('cancel-compaction')"
                                    :pane-id="promptOwnerId"
                                    :tool-preferences="composerTools"
                                    :prompt-selection-revision="promptSelectionRevision"
                                    v-model:model="selectedModel"
                                    :model-variant="modelVariant"
                                    @update:model-variant="modelVariant = sanitizeModelVariant($event)"
                                    :model-inherited="modelInherited"
                                    :project-model-default="Boolean(attachmentProject)"
                                    @use-default-model="resetModel"
                                    v-model:thinking-enabled="
                                        thinkingEnabled
                                    "
                                    v-model:reasoning-effort="
                                        reasoningEffort
                                    "
                                    @close="chatSettingsOpen = false"
                                    @open-system-prompts="
                                        openSystemPromptsFromSettings
                                    "
                                    @open-model-catalog="
                                        openModelCatalogFromSettings
                                    "
                                    @pending-prompt-selected="
                                        (id: string) => emit('pending-prompt-selected', id)
                                    "
                                    @prompt-selected="promptSelectionRevision++"
                                    @new-agent-thread="(threadId: string) => emit('agent-thread-created', { threadId })"
                                />
                            </template>
                        </ResponsiveSettingsSurface>
                        <UButton
                            v-else
                            v-bind="settingsButtonProps"
                            label="Open"
                            type="button"
                            :aria-label="agentMode ? 'Agent settings' : 'Settings'"
                            aria-haspopup="dialog"
                            aria-expanded="false"
                            @pointerenter="warmChatSettings"
                            @pointerdown="warmChatSettings"
                            @focus="warmChatSettings"
                            @click="openChatSettings"
                        >
                            <UIcon :name="iconModelSettings" class="w-4 h-4" />
                        </UButton>
                        <template #fallback>
                            <UButton
                                v-bind="settingsButtonProps"
                                label="Open"
                                type="button"
                                :aria-label="agentMode ? 'Agent settings' : 'Settings'"
                                disabled
                            >
                                <UIcon :name="iconModelSettings" class="w-4 h-4" />
                            </UButton>
                        </template>
                    </ClientOnly>
                </div>
            </template>
            <template #controls v-if="agentMode && props.threadId">
                <AgentComposerControls :key="props.threadId" :controller="agentComposer" :thread-id="props.threadId" />
            </template>
            <template #models v-if="!agentMode">
                <div
                    class="chat-input-composer-actions order-first flex w-full min-w-0 flex-wrap items-center gap-1"
                    v-if="toolbarComposerActions.length"
                >
                    <UTooltip
                        v-for="entry in toolbarComposerActions"
                        :key="`composer-action-${entry.action.id}`"
                        :delay-duration="0"
                        :text="entry.action.tooltip || entry.action.label"
                    >
                        <UButton
                            v-bind="composerActionButtonProps"
                            :aria-label="entry.action.tooltip || entry.action.label || entry.action.id"
                            :disabled="entry.disabled"
                            @click="handleComposerAction(entry)"
                        >
                            <UIcon :name="entry.action.icon" class="w-4 h-4" />
                            <span
                                v-if="entry.action.label"
                                class="text-xs font-medium"
                            >
                                {{ entry.action.label }}
                            </span>
                        </UButton>
                    </UTooltip>
                </div>

                <!-- Model Selector extracted -->
                <div
                    v-if="!isMobile && containerWidth && containerWidth > 400 && selectedModel && previewModels.favoriteModels.value.length"
                    class="chat-input-model-select hidden sm:block sm:flex-1 min-w-0 sm:min-w-[200px] sm:max-w-full"
                >
                    <component
                        :is="$theme.activeComponents.value['model-selector']"
                        v-model:model="selectedModel"
                        :loading="loading"
                        class="w-full min-w-0 max-w-full"
                    />
                </div>

            </template>
            <template #send>
                <AgentContextUsage v-if="agentMode && agentComposer.thread.value?.usage"
                    :usage="agentComposer.thread.value.usage" />
                <ComposerWarnings v-if="hasWarnings" ref="warningButton"
                    :title="modelCannotReadAttachments ? attachmentWarningTitle : undefined"
                    @choose-model="openWarningModels">
                    <p v-if="!online" role="status" class="text-xs text-(--md-on-surface-variant)">
                        Offline. Keep drafting here and reconnect for AI replies.
                    </p>
                    <p v-if="unavailableModelMessage && !modelCannotReadAttachments" role="status" class="text-sm text-muted">{{ unavailableModelMessage }}
                        <UButton size="xs" color="neutral" variant="link" @click="openWarningModels()">Choose model</UButton>
                    </p>
                    <p v-if="failedAttachmentNames.length" role="alert" class="text-sm text-(--md-error)">
                        Attachments could not be saved: {{ failedAttachmentNames.join(', ') }}.
                        Remove and attach those files again.
                    </p>
                    <p v-if="toolPolicyError" role="alert" class="text-xs text-(--md-error)">{{ toolPolicyError }}</p>
                    <div v-if="sendBlock && !modelCannotReadAttachments" role="status" aria-live="polite" class="space-y-2 text-xs">
                        <p>{{ sendBlock.error || 'Edit the request or choose a larger model.' }}</p>
                        <div class="flex flex-wrap gap-2">
                            <UButton v-if="sendBlock.reason !== 'unsupported_input'" size="xs" variant="soft" color="neutral" @click.stop="warningButton?.close(); chatSettingsOpen = true">Chat memory</UButton>
                            <UButton size="xs" variant="ghost" color="neutral" @click.stop="openWarningModels()">Choose model</UButton>
                            <UButton v-if="sendBlock.reason === 'context_full' && !('userMessageId' in sendBlock && sendBlock.userMessageId)" size="xs" variant="ghost" color="neutral" :disabled="loading || toolPolicyBlocksSend" @click.stop="handleSend({ inspectLossyRequest: true })">Review messages to leave out</UButton>
                        </div>
                        <details v-if="lossyPreview" open>
                            <summary class="cursor-pointer py-2">Leave out {{ lossyPreview.omitted_message_count }} earlier messages for this reply</summary>
                            <p>Estimated memory use after leaving out messages: {{ lossyPreview.input_tokens.toLocaleString() }} / {{ lossyPreview.effective_context_tokens.toLocaleString() }} · tokens available for the reply: {{ lossyPreview.reply_tokens.toLocaleString() }}</p>
                            <p>The original history stays saved. This request excludes only the entries below.</p>
                            <ul class="max-h-40 overflow-y-auto space-y-1 py-2" aria-label="Messages omitted from this request">
                                <li v-for="row in lossyPreview.omitted_messages" :key="row.position">{{ row.position + 1 }} · {{ row.role === 'user' ? 'You' : row.role === 'assistant' ? 'Assistant' : 'Instructions' }} · {{ row.excerpt }}</li>
                            </ul>
                            <div class="flex gap-2">
                                <UButton size="xs" variant="soft" color="warning" :disabled="loading || toolPolicyBlocksSend" @click.stop="handleSend({ lossyConfirmation: lossyPreview })">Send with these omissions</UButton>
                                <UButton size="xs" variant="ghost" color="neutral" @click.stop="lossyPreview = undefined">Cancel</UButton>
                            </div>
                        </details>
                    </div>
                    <div v-if="toolCompatibilityMessage" role="status" aria-live="polite" class="grid gap-2.5">
                        <div class="flex items-start gap-2.5">
                            <UIcon :name="iconNotice" class="mt-px size-4 shrink-0 text-(--md-on-surface-variant)" aria-hidden="true" />
                            <div class="min-w-0 flex-1 space-y-0.5">
                                <p class="text-(--md-on-surface)">{{ toolCompatibilityMessage }}</p>
                                <p v-if="toolModelPriceChange" class="text-(--md-on-surface-variant)">{{ toolModelPriceChange }}</p>
                                <p v-if="toolModelBillingChange" class="text-(--md-on-surface-variant)">{{ toolModelBillingChange }}</p>
                            </div>
                        </div>
                        <div class="flex flex-wrap gap-2 ps-6.5">
                            <UButton v-if="toolModelOffer" size="xs" color="primary" @click.stop="resolveToolBlock(toolModelOffer.id)">Use {{ toolModelOfferName }} in this chat</UButton>
                            <UButton size="xs" variant="outline" color="neutral" @click.stop="resolveToolBlock()">Continue without {{ blockedToolsLabel }}</UButton>
                            <UButton v-if="toolModelOffer && !modelCannotReadAttachments" size="xs" variant="ghost" color="neutral" @click.stop="openWarningModels()">Choose model</UButton>
                        </div>
                    </div>
                    <ChatConnectorKeyNotice :chat="compatibilityConnectors" @open="openConnectorSettings" />
                    <ChatProjectChoice v-if="projectChoices.length" :thread-id="props.threadId" :choices="projectChoices" />
                    <div v-if="recovery?.hasPending" ref="recoveryTarget" />
                </ComposerWarnings>
                <UButton v-if="showTouchQuote" key="quote" data-quote-control
                        type="button" color="primary" class="passage-quote-button"
                        :icon="iconQuote"
                        @touchstart.prevent="quoteTouch.onTouchstart" @touchmove.passive="quoteTouch.onTouchmove"
                        @touchend="quoteTouch.onTouchend($event, undefined)" @touchcancel="quoteTouch.onTouchcancel"
                        :aria-label="alreadyQuoted ? 'Quoted' : 'Quote'"
                        :aria-disabled="alreadyQuoted" @pointerdown.prevent @click.stop="queuePassage" />
                <div class="or3-view-stack">
                    <Transition name="or3-fade" @before-leave="makeLeavingInert">
                    <UButton
                        class="chat-input-send-btn"
                        v-if="!showStop || ((agentMode || canQueue) && hasSendableDraft)"
                        key="send"
                        v-bind="sendButtonProps"
                        @pointerdown="beginSendPress"
                        @pointercancel="sendPress = undefined"
                        @contextmenu="canQueue && $event.preventDefault()"
                        @touchstart.passive="sendTouch.onTouchstart"
                        @touchmove.passive="sendTouch.onTouchmove"
                        @touchcancel="sendTouch.onTouchcancel"
                        @touchend="sendTouch.onTouchend($event, undefined)"
                        @click="handleSendClick"
                        :disabled="
                            agentMode
                                ? agentBlocked || !hasSendableDraft
                                : !!unavailableModelMessage || modelCannotReadAttachments || failedAttachmentNames.length > 0 ||
                                    sendBusy ||
                                    !!toolPolicyError ||
                                    viewOnly ||
                                    !hasSendableDraft
                        "
                        type="button"
                        :aria-label="queueingMessage ? 'Send after this reply' : 'Send message'"
                        :title="sendTitle"
                        :aria-busy="sendBusy"
                    >
                        <UIcon :name="sendBusy ? iconLoading : iconSend" class="w-4 h-4" :class="{ 'animate-spin': sendBusy }" aria-hidden="true" />
                    </UButton>
                    <UButton
                        class="chat-input-stop-btn"
                        v-else
                        key="stop"
                        v-bind="stopButtonProps"
                        @click="handleStopClick"
                        type="button"
                        aria-label="Stop generation"
                    >
                        <UIcon :name="iconStop" class="w-4 h-4" />
                    </UButton>
                    </Transition>
                </div>
            </template>
        </ChatComposerLayout>

        <!-- Attachment Thumbnails (Images + Large Text Blocks) -->
        <TransitionGroup
            tag="div"
            name="or3-reveal"
            :key="attachmentTrayRevision"
            ref="attachmentGroup"
            :class="{ 'can-scroll-left': canScrollLeft, 'can-scroll-right': canScrollRight }"
            @scroll.passive="measureAttachmentScroll"
            @after-leave="onAttachmentAfterLeave"
            class="chat-input-attachments relative mx-3.5 mb-3.5 grid gap-3"
            @before-leave="holdLeavingAttachment"
        >
            <!-- Images -->
            <div
                v-for="image in imageAttachments"
                :key="image.key"
                class="chat-input-attachment-image-container relative group aspect-square"
            >
                <img
                    :src="image.url"
                    :alt="'Uploaded Image ' + (image.displayIndex + 1)"
                    class="chat-input-attachment-image w-full h-full object-cover rounded-[var(--md-border-radius-small,var(--md-border-radius))] shadow-sm border-[length:var(--md-border-width)] border-default"
                    @click.stop
                />
                <UButton
                    v-bind="attachmentRemoveBtnProps"
                    @click.stop="removeImage(image.index)"
                    :disabled="loading && !canQueue"
                    aria-label="Remove image"
                    :aria-describedby="`${attachmentNameId}-${image.index}`"
                />
                <div
                    :id="`${attachmentNameId}-${image.index}`"
                    class="chat-input-attachment-image-name absolute bottom-0 left-0 right-0 bg-(--md-inverse-surface)/80 text-(--md-inverse-on-surface) text-[11px] p-1 truncate group-hover:opacity-100 opacity-0 transition-opacity duration-[var(--app-motion-duration-medium,200ms)] ease-[var(--app-motion-easing-standard,ease)] rounded-b-[var(--md-border-radius-small,var(--md-border-radius))]"
                >
                    {{ image.name }}
                </div>
            </div>
            <!-- Document and audio attachments -->
            <div
                v-for="file in fileTiles"
                :key="file.key"
                :data-file-id="file.fileId"
                :class="[
                    'chat-input-attachment-pdf-container relative group aspect-square overflow-hidden rounded-[var(--md-border-radius-small,var(--md-border-radius))] flex items-center justify-center border-[length:var(--md-border-width)] border-default bg-(--md-surface) p-2 text-center',
                    attachmentPdfContainerProps?.class || '',
                ]"
                :data-theme-target="
                    attachmentPdfContainerProps?.['data-theme-target']
                "
                :data-theme-matches="
                    attachmentPdfContainerProps?.['data-theme-matches']
                "
            >
                <div
                    class="chat-input-attachment-pdf-inner flex flex-col items-start justify-center gap-1 min-w-0 w-full h-full text-left"
                    @click.stop
                >
                    <span
                        class="chat-input-attachment-pdf-inner-label text-[10px] font-semibold tracking-wide uppercase text-(--md-on-surface-variant)"
                        >{{ file.label }}</span
                    >
                    <span
                        :id="`${attachmentNameId}-${file.index}`"
                        class="chat-input-attachment-pdf-inner-name text-[11px] leading-snug line-clamp-2 w-full wrap-anywhere"
                        :title="file.name"
                        >{{ file.name }}</span
                    >
                </div>
                <UButton
                    v-bind="attachmentRemoveBtnProps"
                    @click.stop="file.remove()"
                    :disabled="loading && !canQueue"
                    :aria-label="file.removeLabel"
                    :aria-describedby="`${attachmentNameId}-${file.index}`"
                />
            </div>
            <!-- Large Text Blocks -->
            <div
                v-for="{ block, index: tIndex } in pastedBlocks"
                :key="'txt-' + block.id"
                :class="[
                    'chat-input-attachment-text-container relative group col-span-2 rounded-xl overflow-hidden flex items-center justify-center bg-(--md-surface-container-low) p-2 text-center',
                    attachmentTextContainerProps?.class || '',
                ]"
                :data-theme-target="
                    attachmentTextContainerProps?.['data-theme-target']
                "
                :data-theme-matches="
                    attachmentTextContainerProps?.['data-theme-matches']
                "
            >
                <div
                    class="chat-input-attachment-text-inner flex flex-col items-start justify-center min-w-0 w-full pr-4 text-left"
                    @click.stop
                >
                    <span class="w-full truncate text-xs font-medium" :title="block.previewFull">{{ block.preview }}</span>
                    <span class="text-[11px]">TXT · {{ block.wordCount.toLocaleString() }} words</span>
                    <button
                        type="button"
                        class="text-xs underline underline-offset-2 py-1"
                        :disabled="loading || restoringDraft"
                        @mousedown.prevent
                        @click.stop="showInTextField(block.id)"
                    >Show in text field</button>
                </div>
                <UButton
                    v-bind="attachmentRemoveBtnProps"
                    @click.stop="removeTextBlock(tIndex)"
                    :disabled="loading && !canQueue"
                    aria-label="Remove text block"
                />
            </div>
        </TransitionGroup>

        <!-- Drag and Drop Overlay -->
        <div
            v-if="dragging"
            :class="[
                'chat-input-drag-and-drop-overlay absolute inset-0 bg-primary/10 border-primary flex items-center justify-center z-50',
                dragOverlayProps?.class || '',
            ]"
            :data-theme-target="dragOverlayProps?.['data-theme-target']"
            :data-theme-matches="dragOverlayProps?.['data-theme-matches']"
        >
            <div class="text-center">
                <UIcon
                    :name="iconUpload"
                    class="w-12 h-12 mx-auto mb-3 text-primary"
                />
                <p class="text-primary text-sm font-medium">
                    Drop files to attach
                </p>
            </div>
        </div>
        <ClientOnly>
            <component
                v-if="modelCatalogActivated"
                :is="$theme.activeComponents.value['model-catalog-modal']"
                v-model:showModal="showModelCatalog"
                @select="selectedModel = $event"
            />
            <OpenRouterKeyModal v-if="keyModalActivated" v-model:open="showKeyModal" />
        </ClientOnly>
    </ChatComposerShell>
</template>

<script setup lang="ts">
import { disclosureMotionDuration, holdLeavingPosition, makeLeavingInert } from '~/utils/motion';
import { policyNumber, policyString } from '~~/shared/config/operator-policy';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { acceptsAudioInput, acceptsVideoInput, acceptsImageInput, findToolCapableAlternative, formatModelName, formatPerMillion } from '~/utils/modelCatalog';
import { modelPrices } from '~~/shared/ai/model-catalog';
import { isModelHidden } from '~~/shared/ai/workspace-models';
import { useWorkspaceModels } from '~/composables/chat/useWorkspaceModels';
import { useChatConnectorsRead } from '~/composables/connectors/connector-bridge';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import { openRouterToolCapability, stripLegacyThinkingSuffix } from '~~/shared/openrouter/selection';
import { errorDiagnostics, presentError } from '~~/shared/errors';
import { claimAutomaticCompaction, CompactionError } from '~/db/compaction';
import { useContextPreview } from '~/composables/chat/useContextPreview';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { useModelStore } from '~/composables/chat/useModelStore';
import { useToolRegistryRead } from '~/utils/chat/tool-registry-store';
import { PLAIN_TEXT_STARTER_KIT, plainTextInlineNodes } from '~/utils/editor/plain-text-starter-kit';
import { hasConnectorGrant } from '~/utils/chat/tool-preferences';
import { useOpenAiKey } from '~/core/auth/useOpenAiKey';
import { canAdmitTurnModel, filterTurnTools, turnCredentialSource } from '~/utils/chat/turn-model';
import { isServerRouteAvailable } from '~/utils/chat/server-route';
import { resolveReasoningConfig } from '~~/shared/openrouter/reasoning';
import { appendModelVariant } from '~~/shared/openrouter/model-variants';
import { isOpenAiModel } from '~~/shared/openai/models';
import { reportError } from '~/utils/errors';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import {
    computed,
    ref,
    nextTick,
    shallowRef,
    onMounted,
    onBeforeUnmount,
    watch,
    getCurrentInstance,
    useId,
    defineAsyncComponent,
    defineComponent,
    h,
    type Component,
} from 'vue';
import { isMentionSourceEnabled, useOr3Config } from '~/composables/useOr3Config';
import { useSystemPromptsModal } from '~/composables/chat/useSystemPromptsModal';
import { clearPanePendingPrompt, getPanePendingPrompt, setPanePendingPrompt, usePanePendingPrompt } from '~/composables/core/usePanePrompt';
import { resolveOpenRouterKeyAvailability } from '~/core/auth/openRouterKeyAvailability';
import { getPendingAttachmentCount, guardPendingAttachmentSend } from '~/composables/chat/pendingAttachmentGuard';
import type { Editor } from '@tiptap/vue-3';
import type { Extension, Node, JSONContent } from '@tiptap/core';
import { isMobile } from '~/state/global';
import {
    useToast,
    useUserApiKey,
    useOpenRouterAuth,
    useRuntimeConfig,
} from '#imports';
import {
    useComposerActions,
    type ComposerActionEntry,
    type ComposerActionContext,
} from '#imports';
import { useHooks } from '~/core/hooks/useHooks';
import { captureWorkspaceOperation, workspaceFilesAvailable } from '~/utils/chat/workspace-access';
import { mediaReferenceKind } from '~/utils/or-media/composer';
import { getActiveWorkspaceId } from '~/db/client';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { trustedEditorRevision } from '~/composables/plugins/trusted-editor';
import { useIcon } from '~/composables/useIcon';
import {
    getPaneInputTabId,
    registerPaneInput,
    unregisterPaneInput,
} from '~/composables/chat/useChatInputBridge';
import type { UploadedImage } from '~/components/chat/chat-input/types';
import { textBlock } from './chat-input/attachment-preview';
import type { ChatInputSendPayload } from './chat-input/send-payload';
import { releaseAttachment, useChatInputAttachments } from '~/components/chat/chat-input/useChatInputAttachments';
import { importChatTextAttachment, type StoredAttachmentSource } from '~/components/chat/file-upload-utils';
import { FileOriginalUnavailableError } from '~/db/files-util';
import ComposerWarnings from './ComposerWarnings.vue';
import ChatComposerLayout from './ChatComposerLayout.vue';
import AgentComposerNotices from '~/components/agents/AgentComposerNotices.vue';
import AgentComposerControls from '~/components/agents/AgentComposerControls.vue';
import AgentCommandMenu from '~/components/agents/AgentCommandMenu.vue';
import ChatComposerShell from '~/components/chat/ChatComposerShell.vue';
import ChatProjectChoice from '~/components/projects/ChatProjectChoice.vue';
import ChatConnectorKeyNotice from '~/components/connectors/ChatConnectorKeyNotice.vue';
import { useChatModelSelection } from '~/composables/chat/useChatModelSelection';
import { SIGN_IN_PROMPT, useSignInGate } from '~/composables/auth/useSignInGate';
import { VIEW_ONLY_NOTICE, useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import { isBackgroundStreamingEnabled } from '~/utils/chat/background-job-transport';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { useAmbiguousChatProjects, useChatProjectOwner, useChatProjectToolSettings } from '~/composables/projects/useChatProjectOwner';
import { useChatAttachmentDisplay } from '~/composables/chat/useChatAttachmentDisplay';
import { useChatInputTheme } from '~/composables/chat/useChatInputTheme';
import {
    hasDurableSendAcceptance,
    type SendResult,
} from '~/utils/chat/types';
import { useChatQueue, type QueuedSend } from '~/composables/chat/useChatQueue';
import ChatQueuedMessages from './ChatQueuedMessages.vue';
import ChatQueuedEditor from './ChatQueuedEditor.vue';
import PassageQuoteQueue from './chat-input/PassageQuoteQueue.vue';
import { usePassageSelection } from './chat-input/usePassageSelection';
import type { PassageQuote } from './chat-input/types';
import { useWorkspaceTabDrafts, type WorkspaceChatTabDraft } from '~/composables/core/useWorkspaceTabDrafts';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { agentName } from '~~/shared/agents/names';
import { useAgentComposer, type AgentComposerDraft } from '~/composables/agents/useAgentComposer';
import { sanitizeModelVariant } from '~~/shared/openrouter/model-variants';

const online = useOnline();

const AgentContextUsage = defineAsyncComponent(() => import('~/components/agents/AgentContextUsage.vue'));
const OpenRouterKeyModal = defineAsyncComponent(
    () => import('~/components/chat/OpenRouterKeyModal.vue')
);
const ConnectorReadRecovery = defineAsyncComponent(
    () => import('~/components/connectors/ConnectorReadRecovery.vue')
);

const loadChatSettings = () => import('~/components/chat/ChatSettingsPopover.vue');
// Idle warming normally fetches the settings first. If a tap still beats the
// download, the popover or sheet opens at its own width with a skeleton that
// fades in after the shared loading delay, never as an empty box.
const ChatSettingsLoading = defineComponent({
    name: 'ChatSettingsLoading',
    setup() {
        const bar = 'rounded bg-[var(--md-surface-variant)]';
        return () => h('div', {
            class: ['chat-settings-loading or3-loading-delay flex flex-col gap-4 px-4 py-3',
                isMobile.value ? 'flex-1' : 'w-[360px] max-w-[calc(100vw-1.5rem)] min-h-64'],
            role: 'status',
        }, [
            h('span', { class: 'sr-only' }, 'Loading chat settings…'),
            h('div', { class: `h-4 w-28 animate-pulse ${bar}`, 'aria-hidden': 'true' }),
            ...[0, 1, 2, 3, 4].map((row) => h('div', {
                key: row, class: 'flex items-center gap-3 animate-pulse', 'aria-hidden': 'true',
            }, [
                h('div', { class: `size-7 shrink-0 ${bar}` }),
                h('div', { class: `h-3 flex-1 ${bar}` }),
            ])),
        ]);
    },
});
const ChatSettingsPopover = defineAsyncComponent({
    loader: loadChatSettings,
    loadingComponent: ChatSettingsLoading,
    delay: 0,
});
function warmChatSettings() {
    void loadChatSettings().catch(() => undefined);
}

type TipTapModules = {
    Editor: typeof import('@tiptap/vue-3').Editor;
    EditorContent: Component;
    Extension: typeof import('@tiptap/core').Extension;
    Node: typeof import('@tiptap/core').Node;
    StarterKit: typeof import('@tiptap/starter-kit').default;
    Placeholder: typeof import('@tiptap/extensions/placeholder').Placeholder;
};

// Assigned with the editor modules, so it is set whenever an editor exists.
let replaceEditorDocument: typeof import('~/utils/editor/replace-editor-document').replaceEditorDocument;
let tipTapModulesPromise: Promise<TipTapModules> | null = null;
function loadTipTapModules(): Promise<TipTapModules> {
    return (tipTapModulesPromise ??= Promise.all([
        import('@tiptap/vue-3'),
        import('@tiptap/core'),
        import('@tiptap/starter-kit'),
        import('@tiptap/extensions/placeholder'),
        import('~/utils/editor/replace-editor-document'),
    ]).then(([vue3, core, starterKit, placeholder, content]) => {
        replaceEditorDocument = content.replaceEditorDocument;
        return {
            Editor: vue3.Editor,
            EditorContent: vue3.EditorContent as unknown as Component,
            Extension: core.Extension,
            Node: core.Node,
            StarterKit: starterKit.default,
            Placeholder: placeholder.Placeholder,
        };
    }).catch(error => {
        tipTapModulesPromise = null;
        throw error;
    }));
}

// A failed preload must leave the plain-text composer usable. The next
// interaction can retry the upgrade without dropping the current draft.
function warmEditor() {
    void loadTipTapModules().catch(() => undefined);
}

const composerAppContext = getCurrentInstance()?.appContext ?? null;
const EditorContentComponent = shallowRef<Component | null>(null);
const fallbackEditorRef = ref<HTMLElement | null>(null);

function plainTextDoc(value: string): JSONContent {
    return { type: 'doc', content: value.split(/\r?\n/u).map(text => ({
        type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}),
    })) };
}

/**
 * Document whose `getText()` is exactly `value`, with markup kept literal.
 * A blank line starts a paragraph; a single newline stays an inline break.
 */
function literalTextDoc(value: string): JSONContent {
    return { type: 'doc', content: value.replace(/\r\n?/gu, '\n').split('\n\n').map(paragraph => ({
        type: 'paragraph',
        content: plainTextInlineNodes(paragraph.split('\n')),
    })) };
}

function readFallbackText(el: HTMLElement, partial = false): string {
    // Native Enter creates a new paragraph. innerText on their parent adds
    // two line breaks between paragraphs, inserting a blank line on upgrade.
    const blocks = Array.from(el.children);
    if (blocks.length && blocks.length === el.childNodes.length &&
        blocks.every((block): block is HTMLElement => block instanceof HTMLElement && block.matches('p, div'))) {
        return blocks.map((block, index) => {
            const text = block.childElementCount ? block.innerText ?? block.textContent ?? '' : block.textContent ?? '';
            // The final break holds the caret after Shift+Enter. A range
            // ending at that caret already excludes this placeholder.
            return partial && index === blocks.length - 1 ? text : text.replace(/\n$/, '');
        }).join('\n');
    }
    const raw = (el.innerText ?? el.textContent ?? '').replace(/\r\n?/g, '\n');
    if (partial) return raw;
    return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

/** Map the native caret or selection to the paragraphs created by plainTextDoc. */
function fallbackSelection(el: HTMLElement, text: string) {
    const selection = el.ownerDocument.getSelection();
    if (!selection?.anchorNode || !selection.focusNode ||
        !el.contains(selection.anchorNode) || !el.contains(selection.focusNode)) return;
    const position = (node: globalThis.Node, offset: number) => {
        // The common one-line case needs no DOM copy.
        if (node.nodeValue === text && !text.includes('\n')) return 1 + offset;
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        range.setEnd(node, offset);
        const prefix = el.ownerDocument.createElement('div');
        prefix.append(range.cloneContents());
        // Detached elements don't include BR in innerText.
        for (const br of prefix.querySelectorAll('br')) br.replaceWith('\n');
        const before = readFallbackText(prefix, true);
        if (!text.startsWith(before)) return;
        // ProseMirror counts both the closing and opening paragraph boundaries.
        return 1 + before.length + (before.match(/\n/g)?.length ?? 0);
    };
    const from = position(selection.anchorNode, selection.anchorOffset);
    const to = selection.isCollapsed ? from : position(selection.focusNode, selection.focusOffset);
    if (from !== undefined && to !== undefined) return { from, to };
}

function syncFallbackElementText(text: string): void {
    const el = fallbackEditorRef.value;
    if (!el || editor.value) return;
    if (!text) {
        const p = el.querySelector('p');
        if (p && el.childNodes.length === 1) {
            p.innerHTML = '<br>';
            p.classList.add('is-editor-empty');
        } else {
            el.innerHTML = '';
            const nextP = document.createElement('p');
            nextP.className = 'is-editor-empty';
            nextP.dataset.placeholder = composerPlaceholder.value;
            nextP.appendChild(document.createElement('br'));
            el.appendChild(nextP);
        }
        return;
    }
    el.textContent = text;
}

function isEditorExtension(
    value: unknown,
    ExtensionCtor?: typeof import('@tiptap/core').Extension,
    NodeCtor?: typeof import('@tiptap/core').Node
): value is Extension | Node {
    if ((ExtensionCtor && value instanceof ExtensionCtor) || (NodeCtor && value instanceof NodeCtor)) return true;
    if (!value || typeof value !== 'object') return false;
    const candidate = value as {
        type?: unknown;
        name?: unknown;
        config?: unknown;
        configure?: unknown;
    };
    // Installed trusted packages may bundle a second TipTap constructor. Its
    // extension instances still follow the shape consumed by Editor.
    return (candidate.type === 'extension' || candidate.type === 'node') &&
        typeof candidate.name === 'string' && candidate.name.length > 0 &&
        candidate.config !== null && typeof candidate.config === 'object' &&
        typeof candidate.configure === 'function';
}

function contentForEditor(doc: JSONContent, editor: Editor): JSONContent {
    // One unknown node or mark, or an empty text node, would blank the whole draft.
    const convert = (node: JSONContent, parent?: string): JSONContent[] => {
        if (node.type && !editor.schema.nodes[node.type]) {
            const label = [node.attrs?.label, node.attrs?.name, node.attrs?.id]
                .find((value): value is string => typeof value === 'string') ?? '';
            const text = node.type === 'workflow' ? `/${label}` : label;
            const run = text ? [{ type: 'text', text }] : [];
            return parent === 'paragraph' ? run : [{ type: 'paragraph', content: run }];
        }
        const marks = node.marks?.filter(({ type }) => editor.schema.marks[type]);
        return [{
            ...node,
            ...(marks && { marks }),
            ...(node.content && { content: node.content.flatMap((child) => convert(child, node.type)) }),
        }];
    };
    return convert(doc)[0] ?? literalTextDoc('');
}

const props = defineProps<{
    loading?: boolean;
    historyLoading?: boolean;
    containerWidth?: number;
    threadId?: string;
    streaming?: boolean; // assistant response streaming
    queueAfter?: Promise<SendResult>;
    paneId?: string; // provided by ChatContainer so the bridge can key this input
    tabId?: string; // owns ephemeral composer state across pane switches
    contextRevision?: unknown;
    compactThread?: () => Promise<void>;
    compactionBlockedReason?: string;
    compactionState?: import('~/composables/chat/useThreadCompaction').ThreadCompactionState;
    /** Optional pane for queued messages and agent decisions. Agent notices fall back to the composer. */
    noticesTarget?: HTMLElement;
    /** Whether the owner can see this request. If not, brings it into view. */
    showRequest?: (approvalId: string) => boolean;
}>();

// Background recovery can finish before this async input hydrates. Start with
// the same idle controls as SSR, then show the recovered state after our mount.
const composerMounted = ref(false);
// Keep persistence alive in cached panes, but pause UI-only computation and
// prevent asynchronous initialization from reclaiming another view's bridge.
const inputActive = useCachedViewActivity();
let inputReady = false;
const loading = computed(() => composerMounted.value && props.loading);
const streaming = computed(() => composerMounted.value && props.streaming);
onMounted(() => { composerMounted.value = true; });

// Which kind of conversation is this? Decided before any ordinary behaviour:
// agent threads never reach plugin hooks, editor extensions, programmatic
// sends, workspace drafts or an OR3 model.
const agentSession = useAgentSession();
const agentMode = computed(() => agentSession.isAgentThread(props.threadId));
const ordinaryThreadId = () => (agentMode.value ? undefined : props.threadId);

const iconLoading = useIcon('ui.loading');
const iconNotice = useIcon('ui.info');
const iconAttach = useIcon('chat.attach');
const iconModelSettings = useIcon('chat.model.settings');
const iconQuote = useIcon('editor.format.quote');
const iconAddToDraft = useIcon('chat.quote.add');
const iconSend = useIcon('chat.send');
const iconStop = useIcon('chat.stop');
const iconUpload = useIcon('chat.upload');
const iconClose = useIcon('ui.close');

const runtimeConfig = useRuntimeConfig();
// Resolve injected dependencies while setup is active. Event handlers can run
// after the component's setup context has gone away, especially after a slow
// network response or a plugin hook, and must not call inject-backed composables.
const toast = useToast();
const { apiKey, connected } = useUserApiKey();
const { startLogin } = useOpenRouterAuth();
const { signInRequired, promptSignIn } = useSignInGate();
const viewOnly = useViewOnlyAccess();
// A private agent thread isn't workspace content, so a view-only role doesn't apply.
const readOnly = computed(() => viewOnly.value && !agentMode.value);
const composerPlaceholder = computed(() => {
    if (agentMode.value) {
        if (agentSession.state.status === 'launcher') return 'Connect your agent in the sidebar';
        const agent = agentSession.bindingFor(props.threadId!);
        return `Message ${agent ? agentName(agent) : 'your agent'}…`;
    }
    return viewOnly.value ? VIEW_ONLY_NOTICE : signInRequired.value ? SIGN_IN_PROMPT : 'Write something…';
});
const hooks = useHooks();
const openRouterAvailability = computed(() =>
    resolveOpenRouterKeyAvailability(runtimeConfig.public?.openRouter)
);
const allowUserOverride = computed(
    () => openRouterAvailability.value.allowUserOverride
);
const hasInstanceKey = computed(
    () => openRouterAvailability.value.hasInstanceKey
);
const workspaceModelPolicy = useWorkspaceModels().policy;
const observeDirectOffer = ref(false);
const { connection: openAiConnection } = useOpenAiKey(() => !!workspaceModelPolicy.value.selection || observeDirectOffer.value);
function hasModelConnection(id: string) {
    return Boolean(turnCredentialSource(id, { openRouter: openRouterAvailability.value, connected: connected.value,
        apiKey: apiKey.value, openAi: openAiConnection.value }));
}
let componentDisposed = false;
let editorBuild = 0;
let editorInitPromise: Promise<void> | null = null;
let idleEditorTimer: ReturnType<typeof setTimeout> | undefined;
let idleEditorCallbackId: number | undefined;
let typingUpgradeTimer: ReturnType<typeof setTimeout> | undefined;
let fallbackComposing = false;
let pendingFocusAfterInit = false;
let pendingRestoredEditorJson: Record<string, unknown> | undefined;

function cancelIdleEditorInit(): void {
    if (idleEditorTimer !== undefined) {
        clearTimeout(idleEditorTimer);
        idleEditorTimer = undefined;
    }
    if (typingUpgradeTimer !== undefined) {
        clearTimeout(typingUpgradeTimer);
        typingUpgradeTimer = undefined;
    }
    if (idleEditorCallbackId !== undefined && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleEditorCallbackId);
        idleEditorCallbackId = undefined;
    }
}

function ensureEditorInitialized(): Promise<void> {
    if (!process.client || componentDisposed || fallbackComposing) return Promise.resolve();
    if (editor.value && !editor.value.isDestroyed) return Promise.resolve();
    cancelIdleEditorInit();
    if (!editorInitPromise) {
        editorInitPromise = initializeEditor(false).finally(() => {
            editorInitPromise = null;
        });
    }
    return editorInitPromise;
}

function scheduleIdleEditorInit(): void {
    if (!process.client || componentDisposed || editor.value || editorInitPromise) return;
    cancelIdleEditorInit();
    const idleDelayMs = import.meta.env?.MODE === 'test' ? 0 : 2600;
    idleEditorTimer = setTimeout(() => {
        idleEditorTimer = undefined;
        if (componentDisposed || editor.value || editorInitPromise) return;
        const trigger = () => {
            idleEditorCallbackId = undefined;
            if (!componentDisposed && !editor.value && !editorInitPromise) {
                void ensureEditorInitialized();
            }
        };
        if (idleDelayMs > 0 && typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            idleEditorCallbackId = window.requestIdleCallback(trigger, { timeout: 2500 });
        } else {
            trigger();
        }
    }, idleDelayMs);
}

// Warm the settings chunk alongside the idle editor upgrade, independently of
// it, so a first tap on Settings opens the real controls. Focusing the
// composer early cancels only the editor's idle timer, not this one.
let idleSettingsTimer: ReturnType<typeof setTimeout> | undefined;
let idleSettingsCallbackId: number | undefined;
function cancelIdleSettingsWarm(): void {
    clearTimeout(idleSettingsTimer);
    idleSettingsTimer = undefined;
    if (idleSettingsCallbackId !== undefined && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleSettingsCallbackId);
    }
    idleSettingsCallbackId = undefined;
}
function scheduleIdleSettingsWarm(): void {
    // Unit tests mount composers by the hundred; keep the real chunk out of them.
    if (import.meta.env?.MODE === 'test' || componentDisposed) return;
    cancelIdleSettingsWarm();
    idleSettingsTimer = setTimeout(() => {
        idleSettingsTimer = undefined;
        if (componentDisposed) return;
        const warm = () => {
            idleSettingsCallbackId = undefined;
            if (!componentDisposed) warmChatSettings();
        };
        if (typeof window.requestIdleCallback === 'function') {
            idleSettingsCallbackId = window.requestIdleCallback(warm, { timeout: 2500 });
        } else {
            warm();
        }
    }, 2600);
}

function schedulePostTypingUpgrade(): void {
    if (!process.client || componentDisposed || editor.value || editorInitPromise || fallbackComposing) return;
    cancelIdleEditorInit();
    typingUpgradeTimer = setTimeout(() => {
        typingUpgradeTimer = undefined;
        if (!componentDisposed && !editor.value && !editorInitPromise) {
            void ensureEditorInitialized();
        }
    }, 450);
}

// Replacing a live IME composition would insert the provisional text and
// then insert it again when the input method commits the candidate.
function onFallbackComposition(event: CompositionEvent): void {
    fallbackComposing = event.type === 'compositionstart';
    if (fallbackComposing) cancelIdleEditorInit();
    else schedulePostTypingUpgrade();
}

function onFallbackInteract(): void {
    warmEditor();
    schedulePostTypingUpgrade();
}

function onFallbackFocus(): void {
    pendingFocusAfterInit = true;
    warmEditor();
    schedulePostTypingUpgrade();
}

function onFallbackInput(event: Event): void {
    const el = event.currentTarget as HTMLElement | null;
    if (!el) return;
    const nextText = readFallbackText(el);
    composerRevision++;
    if (props.tabId) tabContentRevisions.set(props.tabId, (tabContentRevisions.get(props.tabId) ?? 0) + 1);
    if (nextText || promptText.value) noteDraftEdit(true);
    pendingRestoredEditorJson = undefined;
    promptText.value = nextText;
    if (!restoringDraft.value) scheduleDraftCapture(props.tabId);
    // Keep typing at native 60fps; upgrade immediately only if the user invokes
    // a mention trigger (`@`), otherwise upgrade seamlessly after a short pause.
    if (nextText.includes('@')) {
        void ensureEditorInitialized();
    } else {
        warmEditor();
        schedulePostTypingUpgrade();
    }
}

function onFallbackKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || fallbackComposing || event.isComposing) return;
    if (quotes.value.length || isMobile.value || policyString('workspaceDefaults.composer.desktopEnterBehavior', 'send') === 'newline') return;
    event.preventDefault();
    void handleSend();
}

function onFallbackPaste(event: ClipboardEvent): void {
    void handlePaste(event);
}

async function initializeEditor(replaceExisting = false) {
    if (!process.client) return;
    cancelIdleEditorInit();
    const build = ++editorBuild;
    try {
        const {
            Editor: TipTapEditor,
            EditorContent: LoadedEditorContent,
            Extension: TipTapExtension,
            Node: TipTapNode,
            StarterKit: TipTapStarterKit,
            Placeholder: TipTapPlaceholder,
        } = await loadTipTapModules();
        if (componentDisposed || build !== editorBuild) return;

        // Minimal shortcut: Enter sends, Shift+Enter = newline
        const enterToSend = TipTapExtension.create({
            name: 'enterToSend',
            addKeyboardShortcuts() {
                return {
                    Enter: () => {
                        // Disable auto-send on mobile; allow normal newline
                        if (quotes.value.length || isMobile.value || policyString('workspaceDefaults.composer.desktopEnterBehavior', 'send') === 'newline') return false;
                        // Respect Shift+Enter for newline
                        const ev = window.event as KeyboardEvent | undefined;
                        if (ev?.shiftKey) return false;
                        handleSend();
                        return true; // prevent default newline
                    },
                    'Shift-Enter': () => false, // explicit newline
                };
            },
        });

        // Collect extensions (plugins can augment via hooks)
        let extensions: Array<Extension | Node> = [
            enterToSend,
            TipTapPlaceholder.configure({
                // A view-only composer is read-only but still explains why.
                showOnlyWhenEditable: false,
                placeholder: () => composerPlaceholder.value,
            }),
            TipTapStarterKit.configure(PLAIN_TEXT_STARTER_KIT),
        ];

        // Plugin editor extensions never see a private agent draft.
        if (!agentMode.value) {
            // Request mentions extension (lazy loads if plugin is installed)
            await hooks.doAction('editor:request-extensions');
            if (componentDisposed || build !== editorBuild) return;

            // Allow plugins to add editor extensions via filter
            try {
                const filtered = await hooks.applyFilters(
                    'ui.chat.editor:filter:extensions',
                    extensions
                );
                if (Array.isArray(filtered)) {
                    const next: Array<Extension | Node> = [];
                    for (const item of filtered) {
                        if (isEditorExtension(item, TipTapExtension, TipTapNode)) next.push(item);
                    }
                    if (next.length) extensions = next;
                }
            } catch (error) {
                console.warn('[composer] Editor extension failed', errorDiagnostics(error));
                toast.add({ title: 'Some editor extensions could not load', color: 'warning' });
            }
        }
        if (componentDisposed || build !== editorBuild || fallbackComposing) return;

        const nextEditor = new TipTapEditor({
            extensions,
            editable: !readOnly.value,
            editorProps: {
                attributes: {
                    'aria-label': 'Message input',
                    'aria-multiline': 'true',
                    role: 'textbox',
                },
                // ProseMirror ignores preventDefault on paste; returning true is
                // what keeps an attached paste out of the existing document.
                handlePaste: (_view, event) => {
                    void handlePaste(event);
                    return event.defaultPrevented;
                },
            },
            onUpdate: ({ editor: ed }) => {
                composerRevision++;
                if (props.tabId) tabContentRevisions.set(props.tabId, (tabContentRevisions.get(props.tabId) ?? 0) + 1);
                const nextText = ed.getText();
                if (nextText || promptText.value) noteDraftEdit(true);
                promptText.value = nextText;
                if (!restoringDraft.value) scheduleDraftCapture(props.tabId);
            },
            content: '',
        });
        if (componentDisposed || build !== editorBuild) {
            nextEditor.destroy();
            return;
        }
        const previous = editor.value;
        const previousJson = replaceExisting ? previous?.getJSON() : undefined;
        const fallbackEl = !previous ? fallbackEditorRef.value : null;
        const fallbackFocused = Boolean(
            fallbackEl &&
            document.activeElement &&
            (document.activeElement === fallbackEl || fallbackEl.contains(document.activeElement))
        );
        const fallbackText = fallbackEl ? readFallbackText(fallbackEl) : '';
        const nativeSelection = fallbackFocused && fallbackEl && fallbackText && !pendingRestoredEditorJson
            ? fallbackSelection(fallbackEl, fallbackText) : undefined;
        if (fallbackText && fallbackText !== promptText.value) {
            promptText.value = fallbackText;
        }
        const text = replaceExisting ? previous?.getText({ blockSeparator: '\n' }) ?? promptText.value : promptText.value;
        const selection = previous?.state.selection.from ?? 1;
        const wasFocused = previous?.isFocused ?? (fallbackFocused || pendingFocusAfterInit);
        pendingFocusAfterInit = false;
        previous?.destroy();
        // Replaying a typed @mention can render its popover synchronously,
        // before EditorContent mounts and supplies the editor's Vue context.
        nextEditor.appContext = composerAppContext;
        EditorContentComponent.value = LoadedEditorContent;
        editor.value = nextEditor;
        nextEditor.storage.or3MentionAttachments = { attachImage: attachMentionImage };
        if (replaceExisting && previous) {
            replaceEditorDocument(nextEditor, previousJson
                ? contentForEditor(previousJson, nextEditor) : plainTextDoc(text));
            promptText.value = nextEditor.getText();
            nextEditor.commands.setTextSelection(
                Math.min(selection, nextEditor.state.doc.content.size)
            );
            if (wasFocused) nextEditor.commands.focus();
        } else {
            const restoredJson = pendingRestoredEditorJson;
            pendingRestoredEditorJson = undefined;
            if (restoredJson) {
                replaceEditorDocument(nextEditor, contentForEditor(restoredJson as JSONContent, nextEditor));
                promptText.value = nextEditor.getText();
            } else if (text) {
                replaceEditorDocument(nextEditor, plainTextDoc(text));
            }
            if (!draftHydrated && !restoringDraft.value) {
                await restoreDraft(props.tabId);
            } else if (draftHydrated && pendingStarter) {
                requestConnectorStarter(pendingStarter);
            }
            if (wasFocused && !componentDisposed && editor.value === nextEditor) {
                await nextTick();
                if (!componentDisposed && editor.value === nextEditor && !nextEditor.isDestroyed) {
                    // A selected passage can coexist with a focused phone
                    // composer. Refocusing would erase that selection.
                    const selected = document.getSelection();
                    if (selected && !selected.isCollapsed && !nextEditor.view.dom.contains(selected.anchorNode)) return;
                    if (nativeSelection && nextEditor.getText({ blockSeparator: '\n' }) === fallbackText) {
                        nextEditor.commands.setTextSelection(nativeSelection);
                        nextEditor.commands.focus();
                    } else {
                        nextEditor.commands.focus('end');
                    }
                }
            }
        }
    } catch (err) {
        console.error('[composer] Editor initialization failed', errorDiagnostics(err));
        if (!componentDisposed) toast.add({ title: 'Using the basic message editor', color: 'warning' });
    }
}

onMounted(() => {
    // Capture before the shell's bubbling unload guard evaluates durability.
    window.addEventListener('beforeunload', saveDraftNow, { capture: true });
    window.addEventListener('pagehide', saveDraftNow);
    document.addEventListener('visibilitychange', saveDraftWhenHidden);
    inputReady = true;
    if (!componentDisposed && inputActive.value) registerOwnedInput();
    if (process.client) {
        void restoreDraft(props.tabId);
        scheduleIdleEditorInit();
        scheduleIdleSettingsWarm();
    }
});
watch(trustedEditorRevision, () => {
    if (!componentDisposed && (editor.value || editorInitPromise)) void initializeEditor(true);
});

onBeforeUnmount(() => {
    cancelIdleEditorInit();
    cancelIdleSettingsWarm();
    window.removeEventListener('beforeunload', saveDraftNow, { capture: true });
    window.removeEventListener('pagehide', saveDraftNow);
    document.removeEventListener('visibilitychange', saveDraftWhenHidden);
    componentDisposed = true;
    if (draftSaveNoticeId) toast.remove(draftSaveNoticeId);
    if (draftRestoreNoticeId) toast.remove(draftRestoreNoticeId);
    disposeAttachmentIntake();
    editorBuild++;
    draftRestoreRevision++;
    clearDraftCaptureTimer();
    if (agentMode.value) captureDraft();
    else if (props.tabId) captureDraft(props.tabId);
    else releaseAll();
    try {
        editor.value?.destroy();
    } catch (err) {
        // Silently handle TipTap destroy error
    }
    // With tabs, the draft store owns blob URLs until send/discard/Undo expiry.
    // The legacy host has no draft owner, so it still releases them on unmount.
});

const showModelCatalog = ref(false);
const showKeyModal = ref(false);
const modelCatalogActivated = ref(false);
const keyModalActivated = ref(false);
watch(showModelCatalog, (open) => {
    if (open) modelCatalogActivated.value = true;
});
watch(showKeyModal, (open) => {
    if (open) keyModalActivated.value = true;
});
const chatSettingsOpen = ref(false);
const settingsSurfaceActivated = ref(false);
// Keep the original trigger mounted through pointerdown and keyboard focus.
async function openChatSettings() {
    warmChatSettings();
    settingsSurfaceActivated.value = true;
    await nextTick();
    const root = componentRootRef.value ?? composerShell.value?.rootElement;
    root?.querySelector<HTMLElement>('.chat-input-settings-btn button')?.focus({ preventScroll: true });
    chatSettingsOpen.value = true;
}
// The connector key notice opens settings on that connector's row.
const settingsConnectorId = ref<string | null>(null);
function openConnectorSettings(id: string) {
    warningButton.value?.close();
    settingsConnectorId.value = id;
    chatSettingsOpen.value = true;
}
watch(chatSettingsOpen, (open) => {
    if (open) settingsSurfaceActivated.value = true;
    else settingsConnectorId.value = null;
});
const promptOwnerId = computed(() => props.tabId ?? props.paneId);
const stagedPromptId = usePanePendingPrompt(promptOwnerId);
const promptSelectionRevision = ref(0);
watch(chatSettingsOpen, (open) => {
    if (open) promptSelectionRevision.value++;
});
const systemPromptsModal = useSystemPromptsModal();
watch(systemPromptsModal.isOpen, (open) => {
    if (!open) promptSelectionRevision.value++;
});

function openSystemPrompts(mode: 'home' | 'new' | 'edit' = 'home', promptId?: string) {
    systemPromptsModal.open({
        mode,
        promptId,
        threadId: props.threadId,
        paneId: promptOwnerId.value,
        onSelected: handlePromptSelected,
    });
}

function openSystemPromptsFromSettings(mode: 'home' | 'new' | 'edit' = 'home', promptId?: string) {
    chatSettingsOpen.value = false;
    openSystemPrompts(mode, promptId);
}

function openModelCatalogFromSettings() {
    chatSettingsOpen.value = false;
    showModelCatalog.value = true;
}

const emit = defineEmits<{
    (e: 'send', payload: ChatInputSendPayload): void;
    (e: 'image-add', image: UploadedImage): void;
    (e: 'image-remove', index: number): void;
    (e: 'model-change', model: string): void;
    (e: 'trigger-file-input'): void;
    (e: 'pending-prompt-selected', promptId: string | null): void;
    (e: 'stop-stream'): void; // New event for stopping the stream
    (e: 'resize', payload: { height: number }): void;
    (e: 'cancel-compaction'): void;
    (e: 'connector-read-recovered', threadId: string): void;
    // Agent events carry ids only; private text never leaves the agent session.
    (e: 'agent-send', payload: { threadId: string; requestId: string }): void;
    (e: 'agent-thread-created', payload: { threadId: string }): void;
}>();

const {
    selectedModel,
    modelVariant,
    thinkingEnabled,
    reasoningEffort,
    modelReasoningEfforts,
    modelDefaultReasoningEffort,
    modelSupportsThinking,
    modelInherited,
    useInheritedModel,
    restoreDraftModel,
    armNewChatSelection,
    chooseForThisChat,
} = useChatModelSelection({
    threadId: ordinaryThreadId,
    isConnected: hasModelConnection,
    shouldFetchCatalog: () => !agentMode.value && Boolean(workspaceModelPolicy.value.selection || props.threadId || connected.value || apiKey.value || hasInstanceKey.value || chatSettingsOpen.value || showModelCatalog.value),
    onChange: (modelId) => { if (!agentMode.value) emit('model-change', modelId); },
});

const unavailableModelMessage = computed(() => {
    if (agentMode.value || !workspaceModelPolicy.value.selection) return '';
    if (!selectedModel.value) return 'Connect a model service or ask the workspace owner to update Available models.';
    if (isModelHidden(workspaceModelPolicy.value, selectedModel.value)) return 'Choose an available model for this chat.';
    return '';
});

async function resetModel() {
    try { await useInheritedModel(); }
    catch (error) { reportError(error, { message: 'Could not restore the default model.', toast: true }); }
}
const attachmentProject = useChatProjectOwner(ordinaryThreadId);
const promptText = ref('');
// Fallback textarea ref (used while TipTap not yet integrated / or fallback active)
const editor = ref<Editor | null>(null);
// The placeholder callback only runs on editor transactions; nudge one when
// the session resolves so an empty composer updates without a keystroke.
watch([signInRequired, readOnly], () => {
    const current = editor.value;
    if (!current || current.isDestroyed) return;
    current.setEditable(!readOnly.value, false);
    current.commands.setMeta('signInGate', true);
});

const composerActionContext = (): ComposerActionContext => ({
    editor: agentMode.value ? null : (editor.value as any),
    threadId: ordinaryThreadId() ?? null,
    paneId: props.paneId ?? null,
    isStreaming: !!props.streaming,
    isMobile: isMobile.value,
    isLoading: !!props.loading,
    compactThread: props.compactThread,
    compactionBlockedReason: props.compactionBlockedReason,
});

const composerActions = useComposerActions(composerActionContext);
// Chat memory owns compaction; other extension actions keep their toolbar slots.
const toolbarComposerActions = computed(() => agentMode.value
    ? []
    : composerActions.value.filter((entry) => entry.action.id !== 'or3:compact-thread'));

async function handleComposerAction(entry: ComposerActionEntry) {
    if (entry.disabled) return;
    try {
        await entry.action.handler(composerActionContext());
    } catch (error) {
        console.error('[composer] Action failed', { action: entry.action.id, pluginId: entry.action.pluginId, error: errorDiagnostics(error) });
        toast.add({ title: 'Action failed', description: 'Please try again.', color: 'error' });
    }
}

const {
    sendButtonProps,
    stopButtonProps,
    attachButtonProps,
    settingsButtonProps,
    composerActionButtonProps,
    mainContainerProps,
    editorProps,
    attachmentPdfContainerProps,
    attachmentTextContainerProps,
    attachmentRemoveBtnProps,
    dragOverlayProps,
} = useChatInputTheme(iconClose);

const or3Config = useOr3Config();
const MAX_IMAGES = or3Config.limits.maxFilesPerMessage;
const composerShell = ref<{ rootElement: HTMLElement | null } | null>(null);

const {
    pendingImports,
    attachments,
    uploadedImages,
    largeTextBlocks,
    dropZoneRef,
    isDragging,
    removeImage,
    removeTextBlock,
    releaseAll,
    releaseLeftPreviews,
    dispose: disposeAttachmentIntake,
    replaceDraft,
    handlePaste: handleWorkspacePaste,
    openFileDialog,
    processProgrammaticAttachment,
} = useChatInputAttachments({
    maxFiles: MAX_IMAGES,
    privateIntake: () => agentMode.value ? agentComposer.addFiles : undefined,
    ownerKey: () => props.tabId ?? props.threadId,
    onImageAdd: (attachment) => emit('image-add', attachment),
    onImageRemove: (index) => { if (!agentMode.value) emit('image-remove', index); },
    onTextFile: async (file: File, owner) => {
        owner.assertCurrent();
        const initiatingTab = props.tabId;
        const post = await importChatTextAttachment(file, owner);
        if (componentDisposed || props.tabId !== initiatingTab) throw new Error('File saved in Files; the originating chat is no longer open.');
        owner.assertCurrent();
        if (!isMentionSourceEnabled('documents')) throw new Error('File saved in Files. Enable mentions to insert a chat reference.');
        largeTextBlocks.value.push({ ...textBlock(`@${post.title}`), preview: post.title, fileId: post.id });
    },
});
const agentComposer = useAgentComposer({
    threadId: () => props.threadId,
    read: () => ({ text: promptText.value, attachments: attachments.value, largeTexts: largeTextBlocks.value }),
    write: writeAgentDraft,
    maxFiles: MAX_IMAGES,
    largePasteWords: policyNumber('workspaceDefaults.composer.largePasteThresholdWords', 600),
    notify: (title, description) => toast.add({ title, description, color: 'warning' }),
    focus: () => focus(),
    showRequest: id => props.showRequest?.(id) ?? true,
});
const { blocked: agentBlocked, commands: agentCommands } = agentComposer;
const agentLabel = computed(() => agentComposer.binding.value ? agentName(agentComposer.binding.value) : 'Your agent');
const commandMenu = ref<InstanceType<typeof AgentCommandMenu>>();
const commandFocused = ref(false);
function insertAgentCommand(text: string) {
    if (!agentMode.value) return;
    writeAgentDraft({ text, attachments: attachments.value, largeTexts: largeTextBlocks.value });
    focus();
}

function writeAgentDraft(draft: AgentComposerDraft): void {
    pendingRestoredEditorJson = undefined;
    promptText.value = draft.text;
    if (editor.value) replaceEditorDocument(editor.value as Editor, literalTextDoc(draft.text));
    else syncFallbackElementText(draft.text);
    replaceDraft(draft.attachments, draft.largeTexts);
}
function handlePaste(event: ClipboardEvent): void | Promise<void> {
    // The workspace intake saves files; agent files stay in memory.
    return agentMode.value ? agentComposer.handlePaste(event) : handleWorkspacePaste(event);
}
const agentFileInput = ref<HTMLInputElement | null>(null);
function onAgentFiles(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (agentMode.value) void agentComposer.addFiles(files);
}
const dragging = isDragging;
const failedAttachmentNames = computed(() => attachments.value
    .filter(attachment => attachment.status === 'error')
    .map(attachment => attachment.name));
const previewModels = useModelStore();
const previewModel = computed(() => appendModelVariant(stripLegacyThinkingSuffix(selectedModel.value), modelVariant.value));
const previewReasoning = computed(() => {
    const { model: metadata } = previewModels.resolveKnownModel(selectedModel.value);
    return thinkingEnabled.value && modelSupportsThinking.value ? resolveReasoningConfig({ model: metadata, enabled: true, effort: reasoningEffort.value }) : undefined;
});
const quotes = ref<PassageQuote[]>([]);
const { passage, touch: touchQuote, anchor: quoteAnchor, inComposer: quoteInComposer, position: quotePosition, editing: editingQuote,
    comment: quoteComment, clear: clearSelection, dismiss: dismissPassage, restoreRange } = usePassageSelection(
    () => composerShell.value?.rootElement ?? null, () => inputActive.value && !viewOnly.value && !agentMode.value);
const quotePopoverStyle = computed(() => ({
    left: quotePosition.value.left + 'px',
    top: quotePosition.value.top + 'px',
    transform: quotePosition.value.above ? 'translateY(-100%)' : undefined,
}));
const addedQuoteId = ref('');
let addedQuoteTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(addedQuoteTimer));
const alreadyQuoted = computed(() => quotes.value.some(q => q.id === passage.value?.id && q.text === passage.value.text));
const showTouchQuote = computed(() => quoteAnchor.value && touchQuote.value && !streaming.value &&
    !(quoteInComposer.value && alreadyQuoted.value));
const hasSendableDraft = computed(() => Boolean(quotes.value.length || promptText.value.trim() ||
    uploadedImages.value.length || largeTextBlocks.value.length));
const quoteCommentInput = ref<HTMLInputElement>();
async function openQuote() {
    editingQuote.value = true;
    await nextTick();
    quoteCommentInput.value?.focus({ preventScroll: true });
}
function queuePassage() {
    if (!passage.value || alreadyQuoted.value) return;
    updateQuotes([...quotes.value, { ...passage.value, comment: quoteComment.value.trim() }]);
    addedQuoteId.value = passage.value.id;
    clearTimeout(addedQuoteTimer);
    addedQuoteTimer = setTimeout(() => { addedQuoteId.value = ''; }, 850);
    editingQuote.value = false;
    if (touchQuote.value) {
        if (quoteInComposer.value) dismissPassage();
        else void nextTick(restoreRange);
    }
}
const quoteTouch = useTouchActivation<void>(queuePassage);
const formatQuotes = (items: PassageQuote[]) => items.map(q =>
    [q.text.split(/\r?\n/u).map(line => '> ' + line).join('\n'), q.comment].filter(Boolean).join('\n\n')
).join('\n\n');
const quotedText = computed(() => formatQuotes(quotes.value));
const toolScope = { threadId: ordinaryThreadId, draftId: () => promptOwnerId.value };
const composerTools = useChatToolPreferences(toolScope);
const contextPreview = useContextPreview({ ...toolScope, toolPreferences: composerTools, model: previewModel,
    enabled: () => !agentMode.value && inputActive.value && !props.historyLoading && !props.streaming && !props.loading &&
        Boolean(props.threadId || connected.value || apiKey.value || hasInstanceKey.value || isOpenAiModel(selectedModel.value) || chatSettingsOpen.value || showModelCatalog.value),
    text: () => (agentMode.value ? '' : promptText.value),
    extraText: () => agentMode.value ? '' : [quotedText.value, ...largeTextBlocks.value.map(block => block.text)].filter(Boolean).join('\n\n'),
    attachments: () => (agentMode.value ? [] : attachments.value), promptSelection: stagedPromptId,
    revision: () => [props.contextRevision, promptSelectionRevision.value], reasoning: previewReasoning });
const compactionInProgress = computed(() => props.compactionState && ['capturing', 'generating', 'correcting', 'committing'].includes(props.compactionState.status));
const tabDrafts = useWorkspaceTabDrafts();
// Whose draft this composer is editing, captured at restore so a late capture
// after a workspace or account change still lands with its original owner.
let draftScope = tabDrafts.scope();
// The SSR render has one draft owner. Reuse the setup snapshot so a late
// watcher never calls useState outside Nuxt context. Track switches on the client.
const draftAccountId = computed(() => import.meta.server
    ? draftScope.accountKey
    : getLocalWorkspaceSession()?.user?.id ?? 'local');
let draftSaveNoticeId: string | undefined;
let draftRestoreNoticeId: string | undefined;
// Bumped by every change to what the user sees in the composer. A send clears
// only the revision it submitted, so text typed while it was being prepared
// survives even if it later matches the submitted text.
let composerRevision = 0;
// While admission is pending, pagehide, tab changes and autosave must not
// overwrite the recoverable draft with the temporarily empty composer.
let pendingClear: { tabId?: string; revision: number } | undefined;
const tabContentRevisions = new Map<string, number>();
const restoringDraft = ref(false);
// Empty editor bookkeeping must not compete with a saved buffer being restored.
let draftEditRevision = 0;
let draftTextRevision = 0;
let draftRestoreFailed = false;
let draftHydrated = false;
let pendingStarter: string | undefined;
function noteDraftEdit(textChanged: boolean): void {
    draftEditRevision++;
    if (textChanged) draftTextRevision++;
    pendingStarter = undefined;
    draftRestoreFailed = false;
}
function updateQuotes(next: PassageQuote[]) {
    if (alreadyQuoted.value && !next.some(quote => quote.id === passage.value?.id)) dismissPassage();
    quotes.value = next;
    composerRevision++;
    if (props.tabId) tabContentRevisions.set(props.tabId, (tabContentRevisions.get(props.tabId) ?? 0) + 1);
    noteDraftEdit(false);
    scheduleDraftCapture();
}
watch([promptText, () => attachments.value.slice(), () => largeTextBlocks.value.slice()],
    ([text, files, blocks], [previousText, previousFiles, previousBlocks]) => {
        composerRevision++;
        if (!restoringDraft.value && props.tabId) tabContentRevisions.set(props.tabId, (tabContentRevisions.get(props.tabId) ?? 0) + 1);
        if (text !== previousText || files.length || previousFiles.length || blocks.length || previousBlocks.length)
            noteDraftEdit(text !== previousText);
    }, { flush: 'sync' });
const { settings: aiSettings, ensureLoaded: ensureAiSettingsLoaded } =
    useAiSettings();
function automaticCompactionDue() {
    const preview = contextPreview.state.value;
    if (preview.pending || !preview.admission || !('budget' in preview.admission)) return false;
    return preview.admission.estimate.input_tokens / preview.admission.budget.effective_context_tokens
        >= aiSettings.value.autoCompactThresholdPercent / 100;
}
let autoCompactionAttempt: string | undefined;
watch(() => [inputActive.value, contextPreview.state.value, aiSettings.value.autoCompactContext, aiSettings.value.autoCompactThresholdPercent, props.contextRevision,
    props.threadId, props.loading, props.streaming, compactionInProgress.value], async () => {
    if (!import.meta.client || componentDisposed || agentMode.value || !inputActive.value || !aiSettings.value.autoCompactContext || !props.threadId || !props.compactThread
        || props.loading || props.streaming || compactionInProgress.value || props.compactionBlockedReason) return;
    if (!automaticCompactionDue()) return;
    const threadId = props.threadId; const generation = getWorkspaceGeneration();
    const history = Array.isArray(props.contextRevision) ? props.contextRevision : [];
    const anchor = history.at(-1)?.id;
    if (!anchor) return;
    const attempt = JSON.stringify([generation, threadId, history.map(row => [row.id, row.clock, row.updated_at, row.pending])]);
    if (autoCompactionAttempt === attempt) return;
    autoCompactionAttempt = attempt;
    try {
        if (!await claimAutomaticCompaction(threadId, () => !componentDisposed && inputActive.value && props.threadId === threadId
            && !props.loading && !props.streaming && aiSettings.value.autoCompactContext && !compactionInProgress.value && automaticCompactionDue())) return;
    }
    catch (error) {
        if (!(error instanceof CompactionError)) console.warn('[chat-memory] Could not check automatic compaction eligibility.');
        return;
    }
    if (componentDisposed || !inputActive.value || props.threadId !== threadId || getWorkspaceGeneration() !== generation || props.loading || props.streaming
        || !aiSettings.value.autoCompactContext || compactionInProgress.value || !automaticCompactionDue()) return;
    await compactFromSettings();
});
async function compactFromSettings() {
    clearDraftCaptureTimer(); captureDraft();
    await props.compactThread?.();
}
let draftContentLoading = false;
let loadingEditRevision = 0;
let draftRestoreRevision = 0;
// The picker belongs to this composer. Its grant can settle before the editor's first draft read.
function requestConnectorStarter(text?: string) {
    pendingStarter = undefined;
    if (!text || !inputActive.value || agentMode.value) return;
    if (!draftHydrated || !editor.value) {
        pendingStarter = text;
        return;
    }
    if (editor.value.isEmpty && !promptText.value && !attachments.value.length && !largeTextBlocks.value.length && !quotes.value.length && !pendingImports.value)
        setText(text);
}
watch([() => props.paneId, () => props.tabId, () => props.threadId, draftAccountId, inputActive],
    () => { pendingStarter = undefined; }, { flush: 'sync' });

let draftCaptureTimer: ReturnType<typeof setTimeout> | undefined;

function clearDraftCaptureTimer(): void {
    if (draftCaptureTimer) clearTimeout(draftCaptureTimer);
    draftCaptureTimer = undefined;
}

function scheduleDraftCapture(tabId = props.tabId): void {
    if (!tabId || restoringDraft.value) return;
    clearDraftCaptureTimer();
    draftCaptureTimer = setTimeout(() => {
        draftCaptureTimer = undefined;
        captureDraft(tabId);
    }, 120);
}

function draftComposerSettings(tabId: string) {
    return {
        pendingPromptId: getPanePendingPrompt(tabId),
        model: selectedModel.value,
        modelVariant: modelVariant.value,
        thinkingEnabled: thinkingEnabled.value,
        reasoningEffort: reasoningEffort.value,
    };
}

function captureDraft(tabId = props.tabId, leavingOrdinary = false): void {
    // Agent drafts stay in the agent session's memory, never in saved drafts.
    if (agentMode.value && !leavingOrdinary) {
        if (props.threadId) agentComposer.save(props.threadId);
        return;
    }
    if (pendingClear && pendingClear.tabId === tabId && pendingClear.revision === composerRevision) return;
    // Protect unread drafts unless the user edited this load's composer.
    if (!tabId || (draftContentLoading && draftEditRevision === loadingEditRevision)) return;
    // Preserve unread content before initialization, while retaining files or
    // composer settings that the user may already have selected.
    if (!editor.value && !draftHydrated && !promptText.value.trim() && !attachments.value.length && !largeTextBlocks.value.length && !quotes.value.length && !getPanePendingPrompt(tabId)) return;
    if (draftRestoreFailed && !promptText.value.trim() && !attachments.value.length && !largeTextBlocks.value.length && !quotes.value.length) return;
    const scope = draftScope ?? tabDrafts.scope();
    if (!draftHydrated) tabDrafts.preserveUnreadVersion(tabId, scope);
    draftRestoreFailed = false;
    const saved = tabDrafts.read(tabId, scope);
    tabDrafts.write(tabId, {
        version: 1,
        text: promptText.value,
        // A prop-driven restore can finish before the editor is constructed.
        editorJson: (editor.value?.getJSON() ??
            (saved?.text === promptText.value ? saved.editorJson : undefined)) as Record<string, unknown> | undefined,
        attachments: attachments.value,
        missingAttachments: saved?.missingAttachments,
        missingAttachmentPositions: saved?.missingAttachmentPositions,
        attachmentRefs: saved?.attachmentRefs,
        largeTextBlocks: largeTextBlocks.value,
        quotes: quotes.value,
        composer: draftComposerSettings(tabId),
        updatedAt: Date.now(),
    }, scope);
}

/** Page hide can land inside the capture debounce, so save what the composer holds right now. */
function saveDraftNow(): void {
    clearDraftCaptureTimer();
    captureDraft();
    void tabDrafts.flush();
}

async function restoreSavedVersion(row: import('~/db/client').WorkspaceDraftVersionRow) {
    const current = await flushConnectorRecoveryDraft();
    const tabId = props.tabId!;
    await tabDrafts.restoreVersion(tabId, row, draftScope, current);
    if (!current()) return;
    await restoreDraft(tabId);
    if (draftRestoreFailed) throw new Error('Draft could not be loaded.');
    chatSettingsOpen.value = false;
}

async function flushConnectorRecoveryDraft(): Promise<() => boolean> {
    if (agentMode.value) throw new Error('Open an ordinary chat to do this.');
    const readyAttachments = () => pendingImports.value === 0 && attachments.value.every(attachment => attachment.status === 'ready' && !!attachment.hash);
    if (!readyAttachments()) throw new Error('Wait for draft attachments to finish saving or remove files that could not be saved.');
    const tabId = props.tabId;
    if (!tabId || !draftScope.db || draftContentLoading || restoringDraft.value || draftRestoreFailed)
        throw new Error('Your draft is still loading or could not be restored. Try again from this chat.');
    const scope = draftScope;
    const revision = composerRevision;
    const settings = JSON.stringify(draftComposerSettings(tabId));
    const isCurrent = () => {
        const active = tabDrafts.scope();
        return !componentDisposed && inputActive.value && props.tabId === tabId && composerRevision === revision &&
            !props.loading && !props.streaming && !restoringDraft.value && active.key === scope.key && active.db === scope.db &&
            readyAttachments() && JSON.stringify(draftComposerSettings(tabId)) === settings &&
            !tabDrafts.hasSaveFailure(tabId, scope);
    };
    clearDraftCaptureTimer();
    captureDraft();
    await tabDrafts.flush();
    if (!isCurrent()) throw new Error('Your draft changed or could not be saved. Try again from this chat.');
    return isCurrent;
}

function saveDraftWhenHidden(): void {
    if (document.visibilityState === 'hidden') saveDraftNow();
}

// A failure in another tab/account must not warn about this composer's text.
watch([() => props.tabId, draftAccountId, () => tabDrafts.hasSaveFailure(props.tabId), () => tabDrafts.isArchiveFull(props.tabId)], ([tabId, , failed, full]) => {
    if (draftSaveNoticeId) toast.remove(draftSaveNoticeId);
    draftSaveNoticeId = undefined;
    if (!tabId || !failed) return;
    const scope = tabDrafts.scope();
    draftSaveNoticeId = `draft-save-failed:${encodeURIComponent(scope.key)}:${encodeURIComponent(tabId)}`;
    toast.add({
        id: draftSaveNoticeId,
        title: 'Draft could not be saved',
        description: full
            ? 'Saved drafts are full. Open Settings → Saved drafts, discard a copy you no longer need, then retry.'
            : 'Your unsent message is still here. Recent edits may be lost on reload. Browser storage may be full or blocked, or this draft may be too large.',
        color: 'warning',
        duration: 0,
        actions: [{ label: 'Retry', onClick: () => {
            if (!componentDisposed && props.tabId === tabId && tabDrafts.scope().key === scope.key) void tabDrafts.flush();
        } }],
    });
}, { immediate: true });

function dismissDraftRestoreNotice(): void {
    if (draftRestoreNoticeId) toast.remove(draftRestoreNoticeId);
    draftRestoreNoticeId = undefined;
}

function restoreDraftItems<T>(saved: T[], before: T[], current: T[]) {
    // Carry edits across the read without importing the previous tab's visible items.
    const kept = saved.filter(item => !before.includes(item) || current.includes(item));
    const added = current.filter(item => !before.includes(item) && !kept.includes(item));
    return [...kept, ...added];
}

let draftRestoration: Promise<void> | undefined;
function restoreDraft(tabId = props.tabId, retry = false): Promise<void> {
    draftRestoration = restoreComposerDraft(tabId, retry);
    return draftRestoration;
}

async function restoreComposerDraft(tabId: string | undefined, retry: boolean): Promise<void> {
    clearSelection();
    const revision = ++draftRestoreRevision;
    draftContentLoading = false;
    draftHydrated = false;
    draftRestoreFailed = false;
    if (agentMode.value) {
        agentComposer.load(props.threadId!);
        restoringDraft.value = false;
        draftHydrated = true;
        return;
    }
    if (!tabId) {
        dismissDraftRestoreNotice();
        restoringDraft.value = false;
        draftHydrated = true;
        requestConnectorStarter(pendingStarter);
        return;
    }
    restoringDraft.value = true;
    // The editor stays editable while saved content loads; anything typed meanwhile wins.
    const revisionBeforeLoad = draftEditRevision;
    const textBeforeLoad = draftTextRevision;
    const tabRevisionBeforeLoad = tabContentRevisions.get(tabId);
    const quotesBeforeLoad = retry ? quotes.value.slice() : [];
    if (!retry) quotes.value = [];
    const filesBeforeLoad = attachments.value.slice();
    const blocksBeforeLoad = largeTextBlocks.value.slice();
    const promptBeforeLoad = getPanePendingPrompt(tabId);
    const scope = tabDrafts.scope();
    // Keep any earlier warning until this attempt settles, and give each failure
    // its own id: a removed toast id is deleted after its close animation, which
    // would also drop a same-id warning re-added in that window.
    const noticePrefix = `draft-restore-failed:${encodeURIComponent(scope.key)}:${encodeURIComponent(tabId)}:`;
    const noticeId = `${noticePrefix}${revision}`;
    let editedDuringRestore = false;
    let restored = false;
    let revisionAfterContent: number | undefined;
    try {
        let draft: WorkspaceChatTabDraft | undefined;
        if (tabDrafts.isLoaded(tabId, scope)) {
            draft = tabDrafts.read(tabId, scope);
        } else {
            draftScope = scope;
            loadingEditRevision = revisionBeforeLoad;
            draftContentLoading = true;
            draft = await tabDrafts.load(tabId, scope);
            if (componentDisposed || revision !== draftRestoreRevision || props.tabId !== tabId) return;
        }
        draftContentLoading = false;
        dismissDraftRestoreNotice();
        draftScope = scope;
        editedDuringRestore = draftEditRevision !== revisionBeforeLoad;
        // Text, attachments and pasted blocks are independently editable while IndexedDB is reading.
        const removedQuoteIds = new Set(quotesBeforeLoad.filter(q => !quotes.value.some(current => current.id === q.id)).map(q => q.id));
        const mergedQuotes = new Map((draft?.quotes ?? []).filter(q => !removedQuoteIds.has(q.id)).map(q => [q.id, q]));
        for (const quote of quotes.value) mergedQuotes.set(quote.id, quote);
        quotes.value = [...mergedQuotes.values()];
        if (draftTextRevision === textBeforeLoad) {
            promptText.value = draft?.text ?? '';
            if (editor.value) {
                pendingRestoredEditorJson = undefined;
                const current = editor.value as Editor;
                replaceEditorDocument(current, draft?.editorJson
                    ? contentForEditor(draft.editorJson, current) : literalTextDoc(draft?.text ?? ''));
            } else {
                pendingRestoredEditorJson = draft?.editorJson;
                syncFallbackElementText(draft?.text ?? '');
                if (draft?.editorJson || draft?.text) void ensureEditorInitialized();
            }
        } else if (draft && draft.text !== promptText.value) {
            tabDrafts.preserveUnreadVersion(tabId, scope);
        }
        if (!editedDuringRestore && !pendingImports.value) {
            replaceDraft(draft?.attachments ?? [], draft?.largeTextBlocks ?? []);
        } else {
            // Keep the intake controller and pending uploads owned by this composer.
            attachments.value = restoreDraftItems(draft?.attachments ?? [], filesBeforeLoad, attachments.value);
            largeTextBlocks.value = restoreDraftItems(draft?.largeTextBlocks ?? [], blocksBeforeLoad, largeTextBlocks.value);
        }
        // Restoring saved content also advances the revision. Only subsequent
        // changes belong to the user while default settings are still loading.
        revisionAfterContent = draftEditRevision;
        if (draft?.missingAttachments?.length) {
            toast.add({
                title: 'Attach these files again',
                description: `${draft.missingAttachments.map((item) => item.name).join(', ')} could not be restored after the reload.`,
                color: 'warning',
                duration: 8000,
            });
        }
        if (draft?.composer) {
            // An existing thread owns its own prompt. Do not replace a selection
            // made while this tab's saved draft was loading.
            if (!props.threadId && typeof draft.composer.pendingPromptId === 'string'
                && getPanePendingPrompt(tabId) == null) {
                setPanePendingPrompt(tabId, draft.composer.pendingPromptId);
            }
            // Migrate legacy drafts that stored the web-search toggle.
            restoreDraftModel(draft.composer.model, sanitizeModelVariant(
                draft.composer.modelVariant ??
                    (draft.composer.webSearchEnabled === true
                        ? 'online'
                        : undefined)
            ));
            if (!props.threadId) {
                thinkingEnabled.value = draft.composer.thinkingEnabled;
                reasoningEffort.value = draft.composer.reasoningEffort;
            }
        } else {
            // New chat: apply the dashboard default variant.
            try {
                await ensureAiSettingsLoaded?.();
            } catch {}
            if (
                componentDisposed ||
                revision !== draftRestoreRevision ||
                props.tabId !== tabId
            ) return;
            restoreDraftModel(undefined, sanitizeModelVariant(
                aiSettings.value?.defaultModelVariant
            ));
        }
        restored = true;
    } catch {
        if (componentDisposed || revision !== draftRestoreRevision || props.tabId !== tabId) return;
        draftScope = scope;
        editedDuringRestore = draftEditRevision !== revisionBeforeLoad;
        draftRestoreFailed = !editedDuringRestore;
        // Automatic attempts keep this tab's open warning; swapping it would stack
        // two copies while the old one animates out. A Retry click closes its own
        // toast, so a failed retry shows a fresh one.
        if (retry || !draftRestoreNoticeId?.startsWith(noticePrefix)) {
            dismissDraftRestoreNotice();
            draftRestoreNoticeId = noticeId;
            toast.add({
                id: noticeId,
                title: 'Draft could not be restored',
                description: 'Your saved draft could not be read. Retry to restore it.',
                color: 'warning',
                duration: 0,
                actions: [{ label: 'Retry restore', onClick: () => {
                    if (!componentDisposed && props.tabId === tabId && tabDrafts.scope().key === scope.key) {
                        void restoreDraft(tabId, true);
                    }
                } }],
            });
        }
    } finally {
        // A newer restore owns the flag; only the latest one may release it.
        if (revision === draftRestoreRevision) draftContentLoading = false;
        await nextTick();
        if (!componentDisposed && revision === draftRestoreRevision && props.tabId === tabId) {
            restoringDraft.value = false;
            draftHydrated = restored;
            if (restored) requestConnectorStarter(draftEditRevision === revisionBeforeLoad ? pendingStarter : undefined);
            // Publish concurrent edits before another reader can pick up the stale
            // snapshot. The draft store still batches the IndexedDB write.
            if (editedDuringRestore || (revisionAfterContent !== undefined && draftEditRevision !== revisionAfterContent)) {
                clearDraftCaptureTimer();
                captureDraft(tabId);
            } else if (tabContentRevisions.get(tabId) !== tabRevisionBeforeLoad || (!props.threadId && getPanePendingPrompt(tabId) !== promptBeforeLoad)) {
                scheduleDraftCapture(tabId);
            }
        }
    }
}

// Rebuild the editor whenever the conversation changes kind, so plugin
// extensions never hold a private draft.
function resetEditor(): void {
    cancelIdleEditorInit();
    editorBuild++;
    editorInitPromise = null;
    try { editor.value?.destroy(); } catch { /* already gone */ }
    editor.value = null;
}
async function switchAgentDraft(
    previousTab: string | undefined,
    previousAgent: string | null | undefined,
    nextTab: string | undefined,
    nextAgent: string | null
): Promise<void> {
    if (previousAgent === nextAgent) return;
    if (previousAgent) agentComposer.save(previousAgent);
    else if (previousTab) captureDraft(previousTab, true);
    draftRestoreRevision++;
    draftContentLoading = false;
    restoringDraft.value = true;
    quotes.value = [];
    clearSelection();
    const changesKind = !previousAgent !== !nextAgent;
    if (changesKind) resetEditor();
    if (nextAgent) {
        agentComposer.load(nextAgent);
        restoringDraft.value = false;
        draftHydrated = true;
    } else {
        writeAgentDraft({ text: '', attachments: [], largeTexts: [] });
        draftScope = tabDrafts.scope();
        await restoreDraft(nextTab);
    }
    if (!changesKind) return;
    await nextTick();
    if (componentDisposed) return;
    syncFallbackElementText(promptText.value);
    scheduleIdleEditorInit();
}

// A ref, so ordinary thread changes don't reorder the draft watcher below.
const agentDraftKey = ref<string | null>(null);
watch(
    () => (agentMode.value ? props.threadId! : null),
    (key) => { agentDraftKey.value = key; },
    { immediate: true, flush: 'sync' }
);
watch(
    [() => props.tabId, draftAccountId, agentDraftKey],
    async ([next, account, nextAgent], [previous, previousAccount, previousAgent]) => {
        clearDraftCaptureTimer();
        if (nextAgent || previousAgent) {
            await switchAgentDraft(previous, previousAgent, next, nextAgent);
            return;
        }
        if (previous) captureDraft(previous);
        if (account !== previousAccount && previous) clearPanePendingPrompt(previous);
        // An async restore may fail or take long enough for the new owner to
        // type. Never let the previous owner's content become their starting
        // point, including through undo.
        restoringDraft.value = true;
        pendingRestoredEditorJson = undefined;
        promptText.value = '';
        if (editor.value) replaceEditorDocument(editor.value as Editor, literalTextDoc(''));
        else syncFallbackElementText('');
        replaceDraft([], []);
        quotes.value = [];
        draftScope = tabDrafts.scope();
        await restoreDraft(next);
    }
);
// A different account in the same workspace must not see, or inherit, this text.
watch(() => props.threadId, () => {
    clearSelection();
    if (!props.tabId) quotes.value = [];
});

watch([attachments, largeTextBlocks], () => scheduleDraftCapture(props.tabId), {
    deep: true,
});
watch(
    [selectedModel, modelVariant, thinkingEnabled, reasoningEffort, stagedPromptId],
    () => scheduleDraftCapture(props.tabId),
    { deep: true }
);

function holdLeavingAttachment(element: Element) {
    if (uploadedImages.value.length || largeTextBlocks.value.length) holdLeavingPosition(element);
    else {
        makeLeavingInert(element);
        collapseAttachmentTray();
    }
}

// The last attachment fades out in place. Close the tray's height and margin
// over the same leave, and keep the composer's attachment layout until it has
// closed, so the composer and timeline do not drop ~94px in one frame.
const attachmentTrayRevision = ref(0);
const attachmentTrayCollapsing = ref(false);
let attachmentTrayCollapse: Animation | undefined;
function collapseAttachmentTray() {
    const running = attachmentTrayCollapse;
    if (running) {
        // All attachments left again while the tray was reopening.
        if (running.playbackRate < 0) running.reverse();
        attachmentTrayCollapsing.value = true;
        return;
    }
    const tray = attachmentTray.value;
    const duration = disclosureMotionDuration();
    if (!tray || !duration || typeof tray.animate !== 'function') return;
    const style = getComputedStyle(tray);
    const easing = style.getPropertyValue('--app-motion-easing-standard').trim() || 'ease';
    let animation: Animation;
    try {
        animation = tray.animate([
            {
                height: `${tray.offsetHeight}px`,
                marginTop: style.marginTop,
                marginBottom: style.marginBottom,
                paddingTop: style.paddingTop,
                paddingBottom: style.paddingBottom,
            },
            {
                height: '0px',
                marginTop: '0px',
                marginBottom: '0px',
                paddingTop: '0px',
                paddingBottom: '0px',
            },
        ], { duration, easing, fill: 'forwards' });
    } catch {
        return;
    }
    attachmentTrayCollapse = animation;
    attachmentTrayCollapsing.value = true;
    // A reversed (reopening) collapse hands the tray back to its own layout.
    void animation.finished.then(() => {
        if (attachmentTrayCollapse === animation && animation.playbackRate < 0) finishAttachmentTrayCollapse();
    }, () => {});
}
function finishAttachmentTrayCollapse() {
    const animation = attachmentTrayCollapse;
    attachmentTrayCollapse = undefined;
    attachmentTrayCollapsing.value = false;
    animation?.cancel();
}
function onAttachmentAfterLeave() {
    measureAttachmentScroll();
    const tray = attachmentTray.value;
    if (tray?.querySelector(':scope > .or3-reveal-leave-active')) return;
    // Every departing thumbnail has faded out; its preview can be released.
    releaseLeftPreviews();
    if (!tray?.childElementCount) finishAttachmentTrayCollapse();
}
// An attachment added during the final leave reopens the tray smoothly.
watch(() => uploadedImages.value.length + largeTextBlocks.value.length, (count) => {
    const running = attachmentTrayCollapse;
    if (!count || !running) return;
    attachmentTrayCollapsing.value = false;
    if (running.playbackRate > 0) running.reverse();
}, { flush: 'sync' });
onBeforeUnmount(finishAttachmentTrayCollapse);

const attachmentNameId = useId();
const FILE_LABELS = { image: 'Image', pdf: 'PDF', audio: 'Audio', video: 'Video', text: 'Text' };
const { imageAttachments, fileAttachments } =
    useChatAttachmentDisplay(uploadedImages);

const indexedBlocks = computed(() => largeTextBlocks.value.map((block, index) => ({ block, index })));
const pastedBlocks = computed(() => indexedBlocks.value.filter(({ block }) => !block.fileId));
const fileTiles = computed(() => [
    ...fileAttachments.value.map(file => ({
        key: file.key, fileId: undefined, name: file.name, index: file.index, label: FILE_LABELS[file.kind],
        removeLabel: `Remove ${file.kind === 'pdf' ? 'PDF' : FILE_LABELS[file.kind].toLowerCase()}`,
        remove: () => removeImage(file.index),
    })),
    ...indexedBlocks.value.filter(({ block }) => block.fileId).map(({ block, index }) => ({
        key: block.id, fileId: block.fileId, name: block.preview, index: block.id,
        label: block.preview.match(/\.(txt|md|csv)$/i)?.[1] ?? 'Text',
        removeLabel: `Remove ${block.preview}`, remove: () => removeTextBlock(index),
    })),
]);

const attachmentGroup = shallowRef<{ $el: HTMLElement } | null>(null);
const attachmentTray = computed(() => attachmentGroup.value?.$el);
const canScrollLeft = ref(false);
const canScrollRight = ref(false);

function measureAttachmentScroll() {
    const tray = attachmentTray.value;
    if (!tray) return;
    const extent = tray.scrollWidth - tray.clientWidth;
    const left = getComputedStyle(tray).direction === 'rtl'
        ? extent + tray.scrollLeft
        : tray.scrollLeft;
    canScrollLeft.value = left > 1;
    canScrollRight.value = extent - left > 1;
}

useResizeObserver(attachmentTray, measureAttachmentScroll);
watch(() => imageAttachments.value.length + fileAttachments.value.length + largeTextBlocks.value.length,
    measureAttachmentScroll, { flush: 'post' });

// Multiline drafts get the full composer width; the layout returns to one
// line only once the draft is cleared, so wrapping cannot flip it back and forth.
const editorContainer = ref<HTMLElement | null>(null);
const editorMultiline = ref(false);
const editorOverflowTop = ref(false);
function updateEditorOverflow() {
    // A fractional UI scale can leave a couple of pixels of scroll even
    // when every line fits. Keep the first line legible in that case.
    editorOverflowTop.value = (editorContainer.value?.scrollTop ?? 0) > 3;
}
function updateEditorMultiline() {
    const ed = editor.value;
    const dom = ed && !ed.isDestroyed ? ed.view.dom : fallbackEditorRef.value;
    if (!dom?.isConnected || (ed ? ed.isEmpty : !promptText.value)) {
        editorMultiline.value = false;
    } else if (!editorMultiline.value) {
        const lineHeight = Number.parseFloat(getComputedStyle(dom).lineHeight) || 24;
        editorMultiline.value = dom.scrollHeight > lineHeight * 1.6;
    }
    updateEditorOverflow();
}
// The extra quote action can temporarily wrap a one-line draft. Measure it
// again at the normal send width when the user resumes typing.
watch(showTouchQuote, async (visible, previous) => {
    if (visible || !previous || !editorMultiline.value) return;
    editorMultiline.value = false;
    await nextTick();
    updateEditorMultiline();
});
let editorResizeObserver: ResizeObserver | undefined;
let multilineFrame = 0;
// The plain-text editor can wrap long before typing pauses for TipTap.
// Observe both editors without measuring layout on every keystroke.
watch([editor, fallbackEditorRef], async ([ed, fallback]) => {
    editorResizeObserver?.disconnect();
    await nextTick();
    if (componentDisposed || ed !== editor.value || fallback !== fallbackEditorRef.value ||
        ed?.isDestroyed || typeof ResizeObserver === 'undefined') return;
    const dom = ed?.view.dom ?? fallback;
    if (!dom) return;
    editorResizeObserver ??= new ResizeObserver(() => {
        cancelAnimationFrame(multilineFrame);
        multilineFrame = requestAnimationFrame(updateEditorMultiline);
    });
    editorResizeObserver.observe(dom);
});
watch(promptText, (text) => { if (!text) updateEditorMultiline(); });
onBeforeUnmount(() => {
    editorResizeObserver?.disconnect();
    if (multilineFrame) cancelAnimationFrame(multilineFrame);
});

const triggerFileInput = () => {
    if (agentMode.value) return agentFileInput.value?.click();
    emit('trigger-file-input');
    openFileDialog();
};

/**
 * Focus the editor when clicking on non-interactive areas of the container.
 * This makes the entire chat input container feel clickable.
 */
const handleContainerClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement;
    if (!target) return;
    // Thumbnails are not part of the text field: tapping one must not focus
    // the editor (opening the phone keyboard, hiding the home grid and
    // flashing the focus ring). Their remove buttons handle their own clicks.
    if ((event.target as Element | null)?.closest?.('.chat-input-attachments')) return;

    // List of interactive elements that should NOT trigger focus
    const interactiveTags = [
        'BUTTON',
        'INPUT',
        'TEXTAREA',
        'SELECT',
        'A',
        'LABEL',
    ];
    const interactiveRoles = [
        'button',
        'link',
        'menuitem',
        'option',
        'tab',
        'textbox',
        'combobox',
        'listbox',
    ];

    // Check if the clicked element or any of its ancestors is interactive
    let el: HTMLElement | null = target;
    while (el && el !== dropZoneRef.value) {
        // Check tag name
        if (interactiveTags.includes(el.tagName)) return;
        // Check role attribute
        const role = el.getAttribute('role');
        if (role && interactiveRoles.includes(role)) return;
        // Check if it's a TipTap/ProseMirror editor content (already handles its own focus)
        if (
            el.classList.contains('ProseMirror') ||
            el.classList.contains('tiptap')
        )
            return;
        // Check contenteditable
        if (el.isContentEditable) return;
        // Check for click handlers via data attributes (some UI libraries use these)
        if (el.hasAttribute('data-radix-collection-item')) return;
        el = el.parentElement;
    }

    // A drag from the editor to a toolbar button clicks their common ancestor.
    // Focusing the end here would collapse the selection on the next frame.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && editorContainer.value?.contains(selection.anchorNode)) return;

    // Focus the editor
    if (editor.value) {
        editor.value.commands.focus('end');
    } else {
        pendingFocusAfterInit = true;
        fallbackEditorRef.value?.focus();
        void ensureEditorInitialized();
    }
};

const sendBlock = shallowRef<Extract<SendResult, { status: 'rejected' | 'failed' }>>();
const lossyPreview = shallowRef<import('~/utils/chat/lossy-request').LossyRequestPreview>();
const queueWorkspace = ref(getWorkspaceGeneration());
const stopContextWorkspace = subscribeActiveWorkspaceDb(() => {
    queueWorkspace.value = getWorkspaceGeneration();
    sendBlock.value = undefined; lossyPreview.value = undefined;
});
const chatQueue = useChatQueue({
    thread: () => composerMounted.value ? ordinaryThreadId() : undefined,
    scope: () => {
        void draftAccountId.value;
        void queueWorkspace.value;
        return tabDrafts.scope();
    },
    active: () => inputActive.value && !componentDisposed && !agentMode.value,
    send: queued => performSend({}, undefined, queued),
    warn: title => toast.add({ title, color: 'warning' }),
});
const { items: queuedItems, editing: queueEditor } = chatQueue;
const canQueue = computed(() => !!props.queueAfter && !!streaming.value && !agentMode.value && !chatQueue.steering.value);
function sendQueuedMessage(id: string) {
    if (!streaming.value) return chatQueue.send(id);
    if (canQueue.value && chatQueue.prioritize(id)) emit('stop-stream');
}
function removeQueued(id: string) {
    const undo = chatQueue.remove(id);
    if (undo) toast.add({ title: 'Message removed', actions: [{ label: 'Undo', onClick: undo }] });
}
onBeforeUnmount(stopContextWorkspace);
// Compare each source independently; a watch getter returning a new array
// would also invalidate when a dependency republishes an unchanged value.
const invalidateContextDecision = () => { sendBlock.value = undefined; lossyPreview.value = undefined; };
const contextTools = useToolRegistryRead();
const toolsAcknowledged = ref(false);
const compatibilityModel = computed(() => previewModels.resolveKnownModel(selectedModel.value).model);
const hasImageAttachments = computed(() => attachments.value.some(file => file.kind === 'image'));
const hasAudioAttachments = computed(() => attachments.value.some(file => file.kind === 'audio'));
function unsupportedAttachment(file: UploadedImage) {
    if (agentMode.value) return false;
    const model = compatibilityModel.value;
    if (file.kind === 'audio') return !acceptsAudioInput(model);
    if (file.kind === 'pdf' || (file.kind === 'image' ? acceptsImageInput(model) : acceptsVideoInput(model))) return false;
    return !model || openRouterToolCapability(model) === 'unsupported' ||
        mediaReferenceKind(file.file?.type || file.mime, effectiveToolsFor(model.id)) !== file.kind || !workspaceFilesAvailable();
}
const modelCannotReadAttachments = computed(() => attachments.value.some(unsupportedAttachment));
const attachmentWarningTitle = computed(() => {
    const labels = { image: 'images', video: 'video', audio: 'audio' } as const;
    const kinds = Object.keys(labels) as (keyof typeof labels)[];
    const blocked = kinds.filter(kind => attachments.value.some(file => file.kind === kind && unsupportedAttachment(file)));
    const media = new Intl.ListFormat('en', { type: 'disjunction' }).format(blocked.map(kind => labels[kind]));
    return `This model can’t read ${media}`;
});
const attachmentWarningMessage = computed(() => `${attachmentWarningTitle.value}. Switch models or remove the attachment to send.`);
const warningButton = ref<InstanceType<typeof ComposerWarnings> | null>(null);
const recovery = ref<{ hasPending: boolean } | null>(null);
const recoveryTarget = ref<HTMLElement | null>(null);
const projectChoices = useAmbiguousChatProjects(ordinaryThreadId);
function openWarningModels() {
    warningButton.value?.close();
    showModelCatalog.value = true;
}
const compatibilityConnectors = useChatConnectorsRead(toolScope, composerTools);
const projectToolSettings = useChatProjectToolSettings(ordinaryThreadId);
const selectedToolDefinitions = computed(() => contextTools.getEnabledDefinitions(
    // Match send admission in a local workspace, where the database id is null.
    { workspaceId: getActiveWorkspaceId() ?? 'local', threadId: props.threadId ?? null },
    compatibilityConnectors.preferences.value,
));
const needsToolCompatibility = computed(() => openRouterToolCapability(compatibilityModel.value) !== 'supported');
const needsProjectToolPolicy = computed(() => Boolean(props.threadId) && composerTools.ready.value
    && (selectedToolDefinitions.value.length > 0 || hasConnectorGrant(composerTools.preferences.value)));
const toolPolicyError = computed(() => {
    if (agentMode.value || !needsToolCompatibility.value) return '';
    if (!composerTools.ready.value && composerTools.error.value)
        return 'Couldn’t load this chat’s tool settings. Reload this chat to try again.';
    if (needsProjectToolPolicy.value && projectToolSettings.value === 'unavailable')
        return 'Couldn’t load this chat’s project tool policy. Reload this chat to try again.';
    return '';
});
const toolPolicyPending = computed(() => !agentMode.value && needsToolCompatibility.value && !toolPolicyError.value
    && (!composerTools.ready.value || (needsProjectToolPolicy.value && projectToolSettings.value === undefined)));
const toolPolicyBlocksSend = computed(() => toolPolicyPending.value || Boolean(toolPolicyError.value));
// Like `loading`, busy states start after mount so the server and client render the same button.
const sendBusy = computed(() => agentMode.value
    ? agentComposer.sending.value || agentComposer.readingFiles.value
    : composerMounted.value && (
        props.historyLoading || (loading.value && !canQueue.value) || toolPolicyPending.value ||
        pendingImports.value > 0 || getPendingAttachmentCount(attachments.value) > 0
    ));
const canRunBackgroundTools = computed(() => {
    const config = runtimeConfig.public;
    if (config.ssrAuthEnabled !== true || config.sync?.enabled !== true
        || config.backgroundStreaming?.enabled !== true || !isBackgroundStreamingEnabled(true)) return false;
    const session = getCachedSessionContext();
    return Boolean(session?.authenticated && session.workspace?.id);
});
const effectiveToolsFor = (modelId: string) => {
    const project = projectToolSettings.value;
    if (project === 'unavailable' || (props.threadId && project === undefined)) return [];
    return filterTurnTools(selectedToolDefinitions.value, modelId, {
        project, cloud: runtimeConfig.public.ssrAuthEnabled === true, foreground: Boolean(project) || !canRunBackgroundTools.value,
    });
};
const blockedToolNames = computed(() => {
    const current = compatibilityModel.value;
    if (agentMode.value || !current || toolsAcknowledged.value || toolPolicyBlocksSend.value
        || openRouterToolCapability(current) !== 'unsupported') return [];
    return effectiveToolsFor(current.id).map(tool => tool.function.name);
});
const blockedToolsLabel = computed(() => {
    const blocked = blockedToolNames.value;
    if (!blocked.length) return '';
    const connectors = blocked.filter(name => contextTools.getTool(name)?.chatOptInKey);
    if (!connectors.length) return 'plugins';
    if (connectors.length < blocked.length) return 'plugins or connectors';
    const names = compatibilityConnectors.connectors.value
        .filter(entry => entry.actions.some(action => connectors.includes(action.toolName)))
        .map(entry => entry.name);
    return names.length && names.length <= 2 ? names.join(' and ') : 'connectors';
});
function findModelOffer(eligible: (modelId: string) => boolean) {
    const current = compatibilityModel.value;
    const blocked = blockedToolNames.value;
    if (!blocked.length || !current || !inputActive.value || signInRequired.value || viewOnly.value) return;
    return findToolCapableAlternative(previewModels.catalog.value, current, model => {
        if (!eligible(model.id) || !canAdmitTurnModel(model) || isModelHidden(workspaceModelPolicy.value, model.id)
            || (attachments.value.some(file => file.kind === 'video') && !acceptsVideoInput(model))
            || (hasAudioAttachments.value && !acceptsAudioInput(model))
            || (hasImageAttachments.value && !model.architecture?.input_modalities?.includes('image'))) return false;
        const tools = effectiveToolsFor(model.id);
        return blocked.every(name => tools.some(tool => tool.function.name === name));
    });
}
const hasDirectOfferCandidate = computed(() =>
    (runtimeConfig.public.ssrAuthEnabled === true || isServerRouteAvailable())
    && Boolean(findModelOffer(isOpenAiModel)));
watch(hasDirectOfferCandidate, value => { observeDirectOffer.value = value; }, { immediate: true, flush: 'sync' });
const offerCredentialFor = (modelId: string) => turnCredentialSource(modelId, {
    openRouter: openRouterAvailability.value, connected: connected.value, apiKey: apiKey.value,
    openAi: isOpenAiModel(modelId) && hasDirectOfferCandidate.value ? openAiConnection.value : undefined,
});
const toolModelOffer = computed(() => findModelOffer(modelId => Boolean(offerCredentialFor(modelId))));
const toolModelOfferName = computed(() => toolModelOffer.value ? formatModelName(toolModelOffer.value.name) : '');
// Prices use the catalog's unit: dollars per 1M tokens in and out.
const toolModelPriceChange = computed(() => {
    const offer = toolModelOffer.value;
    const current = compatibilityModel.value;
    if (!offer || !current) return '';
    const next = modelPrices(offer);
    const now = modelPrices(current);
    if (next.input === null || next.output === null) return 'Price unavailable.';
    const input = formatPerMillion(next.input);
    const output = formatPerMillion(next.output);
    const price = `${input} in and ${output} out per 1M tokens`;
    if (now.input === null || now.output === null) return `Costs ${price}.`;
    const previousInput = formatPerMillion(now.input);
    const previousOutput = formatPerMillion(now.output);
    const inputChange = input === previousInput ? 0 : next.input - now.input;
    const outputChange = output === previousOutput ? 0 : next.output - now.output;
    if (!inputChange && !outputChange) return '';
    const direction = inputChange >= 0 && outputChange >= 0 ? 'Costs more'
        : inputChange <= 0 && outputChange <= 0 ? 'Costs less' : 'Price changes';
    return `${direction}: ${price}, instead of ${previousInput} and ${previousOutput}.`;
});
const toolModelBillingChange = computed(() => {
    const offer = toolModelOffer.value;
    const current = compatibilityModel.value;
    if (!offer || !current || isOpenAiModel(offer.id) === isOpenAiModel(current.id)) return '';
    const provider = isOpenAiModel(offer.id) ? 'OpenAI' : 'OpenRouter';
    return offerCredentialFor(offer.id) === 'instance'
        ? `Uses this workspace’s ${provider} key.`
        : `Uses your ${provider} key.`;
});
const missingConnectorKey = computed(() => compatibilityConnectors.ready.value && compatibilityConnectors.missingKeys.value.length > 0);
// Either choice removes the notice, so the draft takes focus back.
function resolveToolBlock(modelId?: string) {
    if (modelId) {
        if (toolModelOffer.value?.id !== modelId) return;
        chooseForThisChat(modelId);
    } else {
        toolsAcknowledged.value = true;
    }
    warningButton.value?.close();
    editor.value?.commands.focus('end');
}
const toolCompatibilityMessage = computed(() => {
    if (!blockedToolsLabel.value) return '';
    const name = compatibilityModel.value ? formatModelName(compatibilityModel.value.name) : 'This model';
    return `${name} can’t use ${blockedToolsLabel.value}.${toolModelOffer.value ? ` ${toolModelOfferName.value} can.` : ''}`;
});
const modelCompatibilityMessage = computed(() => modelCannotReadAttachments.value ? attachmentWarningMessage.value : toolCompatibilityMessage.value);
const hasWarnings = computed(() => !agentMode.value && Boolean(
    !online.value || unavailableModelMessage.value || failedAttachmentNames.value.length || toolPolicyError.value ||
    sendBlock.value || modelCompatibilityMessage.value || missingConnectorKey.value ||
    projectChoices.value.length || recovery.value?.hasPending
));
watch([selectedModel, () => props.threadId], () => { toolsAcknowledged.value = false; });
watch([() => props.threadId, () => props.contextRevision, selectedModel, modelVariant,
    thinkingEnabled, reasoningEffort, promptText, stagedPromptId, promptSelectionRevision, aiSettings,
    () => contextTools.listTools.value.map((tool) => [tool.definition, tool.enabled.value])], invalidateContextDecision);
// Attachment processing mutates the existing array and its pending/hash fields.
// A shallow ref watch misses those changes and leaves an obsolete decision visible.
watch([quotes, attachments, largeTextBlocks], invalidateContextDecision, { deep: true });
function clearSubmittedDraft() {
    clearDraftCaptureTimer();
    if (isMobile.value && inputActive.value && editor.value?.isFocused) editor.value.view.dom.blur();
    quotes.value = [];
    clearSelection();
    pendingRestoredEditorJson = undefined;
    promptText.value = '';
    if (editor.value) editor.value.commands.clearContent(false);
    else syncFallbackElementText('');
    // Sending removes the whole tray in the same patch as the text. Only
    // manual removals should play a leave transition. Keep the blobs for retry.
    if (attachments.value.length || largeTextBlocks.value.length || attachmentTrayCollapsing.value) {
        finishAttachmentTrayCollapse();
        attachmentTrayRevision.value++;
        replaceDraft([], []);
    }
}

/** Agent sends go to the connector only; no ordinary hook or payload sees them. */
async function sendToAgent(explicitText?: string, confirmed = false, steer = false): Promise<SendResult> {
    // Programmatic and plugin sends never reach a private agent.
    if (explicitText !== undefined) return { status: 'rejected', reason: 'filtered' };
    const threadId = props.threadId!;
    if (!agentMode.value) return { status: 'rejected', reason: 'filtered' };
    const sent = agentComposer.send(confirmed, steer);
    if (isMobile.value && editor.value?.isFocused) editor.value.view.dom.blur();
    const result = await sent;
    if (result.status === 'accepted' || result.status === 'detached') emit('agent-send', { threadId, requestId: result.requestId });
    return result;
}
const showStop = computed(() => agentMode.value
    ? agentComposer.showStop.value
    : streaming.value);
async function handleStopClick() {
    if (!agentMode.value) {
        chatQueue.stop();
        return emit('stop-stream');
    }
    const result = await agentComposer.cancel();
    if (!result.ok && result.error) toast.add({ title: result.error, color: 'warning' });
}
// A short yes or no can answer the pending permission immediately.
const queueingMessage = computed(() => canQueue.value || (agentMode.value && agentComposer.working.value &&
    !agentComposer.approvals.value.some(request => request.kind === 'approval')));
const sendTitle = computed(() => {
    if (canQueue.value) return 'Send after this reply. Hold to stop this reply and send now.';
    if (queueingMessage.value) return 'Send after this reply';
    if (agentMode.value) return agentComposer.readiness.value.message;
    return props.historyLoading ? 'Loading conversation history' : undefined;
});

async function handleSend(decision: { inspectLossyRequest?: boolean; lossyConfirmation?: import('~/utils/chat/lossy-request').LossyRequestPreview } = {}, explicitText?: string): Promise<SendResult> {
    // Resolve the conversation type before anything ordinary runs.
    if (agentMode.value) return sendToAgent(explicitText);
    const result = await performSend(decision, explicitText);
    if (explicitText !== undefined) return result;
    if ((result.status === 'rejected' || result.status === 'failed') && ['context_full', 'model_metadata_unavailable', 'invalid_context_limit', 'invalid_output_limit', 'unsupported_input'].includes(result.reason)) {
        sendBlock.value = result;
        if (result.status === 'rejected') lossyPreview.value = result.lossyPreview;
        await nextTick();
        warningButton.value?.show();
    } else if (result.status === 'rejected' && (
        (result.reason === 'client_limit' && (modelCompatibilityMessage.value || failedAttachmentNames.value.length)) ||
        (result.reason === 'unavailable' && (unavailableModelMessage.value || toolPolicyError.value || !online.value || missingConnectorKey.value))
    )) {
        warningButton.value?.show();
    } else if (result.status === 'rejected' && result.reason === 'unavailable' && result.error) {
        // The draft is kept; say why it did not send instead of ignoring the Enter.
        toast.add({ title: 'Message not sent', description: result.error, color: 'warning', duration: 3500 });
    }
    return result;
}
const performSend = async (
    decision: { inspectLossyRequest?: boolean; lossyConfirmation?: import('~/utils/chat/lossy-request').LossyRequestPreview },
    explicitText?: string, queued?: QueuedSend, steer = false
): Promise<SendResult> => {
    const independent = explicitText !== undefined;
    const after = !independent && !queued && !decision.inspectLossyRequest && !decision.lossyConfirmation && canQueue.value
        ? props.queueAfter : undefined;
    if (props.historyLoading || (props.loading && !after) || toolPolicyPending.value || (steer && !after) ||
        (queued && (!queued.current() || props.streaming))) return { status: 'rejected', reason: 'busy' };
    if (queued && queued.draft.composer?.model !== selectedModel.value)
        return { status: 'rejected', reason: 'unavailable', error: 'Switch back to the queued model to send this message.' };
    if (unavailableModelMessage.value) return { status: 'rejected', reason: 'unavailable', error: unavailableModelMessage.value };
    if (toolPolicyError.value) return { status: 'rejected', reason: 'unavailable', error: toolPolicyError.value };
    if (viewOnly.value) return { status: 'rejected', reason: 'unavailable' };
    if (!online.value) {
        return {
            status: 'rejected',
            reason: 'unavailable',
            error: independent
                ? 'Reconnect to send your message.'
                : 'Reconnect to send your message. Your draft is still here.',
        };
    }
    if (queued?.attachments.some(unsupportedAttachment))
        return { status: 'rejected', reason: 'client_limit', error: 'The queued model can’t read these attachments.' };
    const compatibilityMessage = independent || queued ? toolCompatibilityMessage.value : modelCompatibilityMessage.value;
    if (compatibilityMessage) return { status: 'rejected', reason: 'client_limit', error: compatibilityMessage };
    // Account first: a signed-out visitor cannot use any key, so never ask for one.
    if (signInRequired.value) {
        if (!queued) promptSignIn();
        return { status: 'rejected', reason: 'missing_credentials' };
    }
    if (
        !independent && !queued && !guardPendingAttachmentSend(attachments.value, failedAttachmentNames.value.length ? null : toast, {
            pendingTextImports: pendingImports.value,
            description: 'Please wait for attachments to finish before sending.',
            duration: 2600,
        })
    ) {
        return { status: 'rejected', reason: 'client_limit' };
    }
    // OpenRouter models need an OpenRouter connection; the server checks OpenAI keys itself.
    if (!isOpenAiModel(selectedModel.value) && !connected.value && !apiKey.value && !hasInstanceKey.value) {
        if (!allowUserOverride.value) {
            toast.add({
                title: 'Instance key required',
                description:
                    'This deployment requires a managed OpenRouter key. Contact your administrator.',
                color: 'primary',
                duration: 5000,
            });
            return { status: 'rejected', reason: 'missing_credentials' };
        }
        // Show toast with action to initiate login
        toast.add({
            id: 'need-openrouter-login',
            title: 'Connect to OpenRouter',
            description: 'You need an OpenRouter API key to send messages.',
            color: 'primary',
            duration: 8000,
            actions: [
                {
                    label: 'Connect',
                    onClick: () => startLogin(),
                    size: 'sm',
                },
                {
                    label: 'Paste a key',
                    onClick: () => {
                        showKeyModal.value = true;
                    },
                    size: 'sm',
                    variant: 'link',
                },
            ],
        });
        return { status: 'rejected', reason: 'missing_credentials' };
    }
    if (queued || (independent ? explicitText.trim() : hasSendableDraft.value)) {
        // Provide the current editor JSON to hooks so downstream filters (mentions)
        // can extract structured mentions before the text is flattened.
        // Programmatic text is literal text, never editor HTML or the user's mentions.
        const submittedText = queued?.draft.text ?? (independent ? explicitText : promptText.value);
        const editorJson = queued ? queued.draft.editorJson : independent ? undefined : editor.value?.getJSON() ?? pendingRestoredEditorJson;
        const draftDoc: JSONContent = structuredClone(editorJson ?? plainTextDoc(submittedText));
        const submittedQuotes = queued ? queued.draft.quotes ?? [] : independent ? [] : quotes.value.slice();
        const submittedAttachments = queued?.attachments ?? (independent ? [] : attachments.value.slice());
        const submittedLargeTexts = queued?.draft.largeTextBlocks ?? (independent ? [] : largeTextBlocks.value.slice());
        const submittedTabId = props.tabId; const submittedThreadId = props.threadId;
        const submittedScope = draftScope;
        const submittedWorkspaceGeneration = getWorkspaceGeneration();
        const submittedSettings = queued?.draft.composer ?? {
            model: selectedModel.value,
            modelVariant: modelVariant.value,
            thinkingEnabled: thinkingEnabled.value && modelSupportsThinking.value,
            reasoningEffort: thinkingEnabled.value && modelSupportsThinking.value ? reasoningEffort.value ?? null : null,
        };
        if (after) {
            if (submittedScope.key !== tabDrafts.scope().key || restoringDraft.value ||
                !chatQueue.enqueue({
                    version: 1, text: submittedText, editorJson: draftDoc, quotes: submittedQuotes,
                    attachments: submittedAttachments, largeTextBlocks: submittedLargeTexts,
                    composer: { ...submittedSettings, reasoningEffort: submittedSettings.reasoningEffort ?? undefined },
                    updatedAt: Date.now(),
                }, after, steer)) return { status: 'rejected', reason: 'busy' };
            clearSubmittedDraft();
            tabDrafts.discard(submittedTabId, submittedScope);
            for (const file of submittedAttachments) releaseAttachment(file);
            if (steer) emit('stop-stream');
            return { status: 'accepted', requestId: 'queued' };
        }
        // Materialize file references only on the outgoing copy. Drafts and queued
        // edits keep the original editor document and independently removable tiles.
        const submittedEditorDoc = { ...draftDoc, content: [...(draftDoc.content ?? [])] };
        const files = submittedLargeTexts.filter(block => block.fileId);
        const fileLabels = files.map(block => block.text).join(' ');
        if (files.length) {
            const content: JSONContent[] = [];
            for (const file of files) {
                if (content.length) content.push({ type: 'text', text: ' ' });
                content.push({ type: 'mention', attrs: { id: file.fileId, source: 'file', label: file.preview } });
            }
            submittedEditorDoc.content.push({ type: 'paragraph', content });
        }
        const messageText = independent ? explicitText :
            [formatQuotes(submittedQuotes), submittedText, fileLabels].filter(Boolean).join('\n\n');
        // Programmatic sends, queued follow-ups and previews never own the live draft.
        const ownsDraft = !independent && !queued && !decision.inspectLossyRequest;
        if (ownsDraft) captureDraft();
        const saved = ownsDraft ? tabDrafts.peek(submittedTabId, submittedScope) : undefined;
        // The live slot can be replaced while a hook is awaiting admission.
        // Keep this send's document and trays with its captured account and database.
        const pendingDraft = saved && {
            ...saved, editorJson: draftDoc, attachments: submittedAttachments,
            largeTextBlocks: submittedLargeTexts, quotes: submittedQuotes,
        };
        if (ownsDraft) clearSubmittedDraft();
        const cleared = { tabId: submittedTabId, revision: composerRevision };
        if (ownsDraft) pendingClear = cleared;
        const tabRevision = submittedTabId && tabContentRevisions.get(submittedTabId);
        const submission: { result?: Promise<SendResult>; acceptance?: Promise<SendResult> } = {};
        const admit = async (): Promise<SendResult> => {
            try {
                // Fire as an action to avoid transforming data; listeners can stash it
                if (!decision.inspectLossyRequest) {
                    await hooks.doAction('ui.chat.editor:action:before_send', structuredClone(submittedEditorDoc));
                }
            } catch (e) {
                // Silently handle editor JSON dispatch failure
            }

            if (componentDisposed || (queued && !queued.current()) || getWorkspaceGeneration() !== submittedWorkspaceGeneration
                || submittedScope.key !== tabDrafts.scope().key
                || props.tabId !== submittedTabId || props.threadId !== submittedThreadId) {
                return { status: 'rejected', reason: 'filtered' };
            }

            // A new chat's first send creates its thread; that chat keeps this composer's explicit model.
            if (!props.threadId) armNewChatSelection();
            emit('send', {
                ...decision,
                ...submittedSettings,
                editorDoc: submittedEditorDoc,
                text: messageText,
                images: submittedAttachments, // backward compatibility
                attachments: submittedAttachments,
                largeTexts: submittedLargeTexts.filter(block => !block.fileId),
                registerResult: (result, acceptance = result) => {
                    submission.result = result;
                    submission.acceptance = acceptance;
                },
            });
            // A parent that cannot accept the request returns the draft.
            const sendResult = submission.result;
            if (!sendResult) {
                return {
                    status: 'failed',
                    requestId: 'composer-send',
                    reason: 'stream_error',
                    error: 'No chat submission handler accepted the request.',
                };
            }
            return submission.acceptance ?? sendResult;
        };
        const acceptance = await admit().catch((error: unknown): SendResult => ({
            status: 'failed', requestId: 'composer-send', reason: 'stream_error',
            error: error instanceof Error ? error.message : String(error),
        }));
        queued?.accepted(acceptance);
        const accepted = hasDurableSendAcceptance(acceptance) && acceptance.status !== 'failed' && acceptance.status !== 'aborted';
        const sameScope = getWorkspaceGeneration() === submittedWorkspaceGeneration && submittedScope.key === tabDrafts.scope().key;
        // An agent composer is never the view an ordinary send came from.
        const sameView = sameScope && !componentDisposed && !agentMode.value && props.tabId === submittedTabId &&
            (!submittedThreadId || props.threadId === submittedThreadId);
        const untouched = sameView && composerRevision === cleared.revision;
        function offerArchiveRetry() {
            if (componentDisposed || submittedWorkspaceGeneration !== getWorkspaceGeneration() ||
                submittedScope.key !== tabDrafts.scope().key) return;
            toast.add({
                title: 'Couldn’t save the earlier message',
                description: 'Check browser storage and available space in Saved drafts.',
                color: 'warning', duration: 0,
                actions: [{ label: 'Retry save', onClick: archive }],
            });
        }
        let pendingCopy: Awaited<ReturnType<typeof tabDrafts.archiveUnsent>>;
        const archive = async () => {
            if (!submittedTabId || !pendingDraft) return;
            try {
                if (pendingCopy) {
                    if (submittedScope.key === tabDrafts.scope().key) await tabDrafts.retryUnsent(pendingCopy);
                    return;
                }
                pendingCopy = await tabDrafts.archiveUnsent(submittedTabId, pendingDraft, submittedScope);
                if (!pendingCopy) return;
                if (pendingCopy.retryable) return offerArchiveRetry();
                if (!componentDisposed && submittedScope.key === tabDrafts.scope().key) {
                    toast.add({
                        title: 'Earlier message too large to save',
                        description: 'Download it from Settings → Saved drafts before closing this page.',
                        color: 'warning',
                    });
                }
            } catch {
                offerArchiveRetry();
            }
        };
        if (pendingClear === cleared) pendingClear = undefined;
        if (ownsDraft && !sameScope && submittedTabId && saved &&
            !hasDurableSendAcceptance(acceptance) && tabDrafts.peek(submittedTabId, submittedScope) !== saved) {
            await archive();
        }
        if (ownsDraft && (sameScope || !submittedTabId)) {
            // Save intervening edits before releasing previews from the submitted draft.
            if (sameView && !untouched && submittedTabId && tabContentRevisions.get(submittedTabId) !== tabRevision)
                captureDraft();
            const current = tabDrafts.peek(submittedTabId, submittedScope);
            if (!accepted && untouched && (!saved || current === saved)) {
                quotes.value = submittedQuotes;
                promptText.value = submittedText;
                if (editor.value) editor.value.commands.setContent(draftDoc, { emitUpdate: false });
                else {
                    pendingRestoredEditorJson = draftDoc;
                    syncFallbackElementText(submittedText);
                }
                replaceDraft(submittedAttachments, submittedLargeTexts);
            } else if (accepted && saved && current === saved) {
                // A tab can leave and return during admission. Clear a restored
                // copy only if the user hasn't edited it in the meantime.
                if (sameView && !untouched && submittedTabId && tabContentRevisions.get(submittedTabId) === tabRevision)
                    clearSubmittedDraft();
                tabDrafts.discard(submittedTabId, submittedScope);
            } else if (!current || current !== saved) {
                if (submittedTabId && saved && current && !hasDurableSendAcceptance(acceptance)) {
                    // A later edit owns the live slot. Keep the refused message in Saved drafts.
                    await archive();
                }
                // Detached attachment URLs no longer belong to a saved draft.
                for (const file of submittedAttachments) {
                    if (!current?.attachments.some(item => item.url === file.url) &&
                        !attachments.value.some(item => item.url === file.url)) releaseAttachment(file);
                }
            }
        }
        if (!accepted || !submission.result) return acceptance;
        const sendResult = submission.result;
        if (sameScope) void previewModels.recordRecentModel(submittedSettings.model).catch(() => {});
        if (!ownsDraft) return await sendResult;
        const clearedRevision = composerRevision;
        const clearedThread = props.threadId;
        try {
            const result = await sendResult;
            if (result.status === 'failed' && result.recoverPrompt &&
                (submittedText || submittedQuotes.length || submittedLargeTexts.length)) {
                const stillOwnsEditor = sameView && !componentDisposed && !agentMode.value &&
                    submittedWorkspaceGeneration === getWorkspaceGeneration() &&
                    submittedScope.key === tabDrafts.scope().key && props.tabId === submittedTabId &&
                    props.threadId === clearedThread;
                if (!stillOwnsEditor) {
                    // The missing-row check can precede a slow error hook. Never
                    // touch the replacement editor or revive removed history.
                    const db = submittedScope.db;
                    const originThread = submittedThreadId ?? (sameView ? clearedThread : undefined);
                    const messageId = result.userMessageId;
                    if (db && messageId && await db.transaction('r', db.threads, db.messages, async () =>
                        !(originThread && (await db.threads.get(originThread))?.deleted) &&
                        !await db.messages.get(messageId)
                    ).catch(() => false)) await archive();
                    return result;
                }
                if (!untouched || composerRevision !== clearedRevision || hasSendableDraft.value || promptText.value) {
                    // The confirmed missing turn has no saved Retry target.
                    // Keep its original draft separate from subsequent typing.
                    await archive();
                    return result;
                }
                // Keep a recoverable draft, never a second persisted turn.
                if (editor.value) editor.value.commands.setContent(contentForEditor(draftDoc, editor.value as Editor), { emitUpdate: true });
                else setText(submittedText);
                quotes.value = submittedQuotes;
                largeTextBlocks.value = submittedLargeTexts;
            }
            return result;
        } catch (error) {
            return {
                status: 'failed',
                requestId: 'composer-send',
                reason: 'stream_error',
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }
    return { status: 'rejected', reason: 'filtered' };
};

// Only a deliberate hold on the same streaming reply can interrupt it.
let sendPress: { turn: Promise<SendResult>; start: number } | undefined;
function beginSendPress(event: PointerEvent) {
    sendPress = event.button === 0 && canQueue.value && props.queueAfter
        ? { turn: props.queueAfter, start: performance.now() } : undefined;
}
const sendTouch = useTouchActivation<void>(() => handleSendClick());
function handleSendClick(event?: MouseEvent): void {
    const press = sendPress;
    sendPress = undefined;
    const held = press && press.turn === props.queueAfter && event?.detail !== 0 &&
        performance.now() - press.start >= 650;
    if (canQueue.value && (held || event?.metaKey || event?.ctrlKey)) {
        void performSend({}, undefined, undefined, true);
        return;
    }
    void handleSend();
}

// Imperative bridge API (used by programmatic pane plugin sends)
async function showInTextField(id: string) {
    const tab = props.tabId;
    const fallback = fallbackEditorRef.value;
    const range = !editor.value && fallback
        ? fallbackSelection(fallback, readFallbackText(fallback)) : undefined;
    await ensureEditorInitialized();
    const current = editor.value;
    const index = largeTextBlocks.value.findIndex(block => block.id === id);
    const block = largeTextBlocks.value[index];
    if (!block || componentDisposed || tab !== props.tabId || loading.value || restoringDraft.value) return;
    if (!current?.isEditable || current.isDestroyed) {
        toast.add({ title: 'Editor unavailable', description: 'Your pasted text is still attached.', color: 'warning' });
        return;
    }
    // Paragraphs serialize with two newlines. Inline breaks keep the original
    // spacing and text nodes keep markup literal.
    const content = plainTextInlineNodes(block.text.split(/\r\n?|\n/));
    const paragraph = current.schema.nodeFromJSON({ type: 'paragraph', content });
    const slice = paragraph.slice(0, paragraph.content.size);
    const chain = current.chain();
    if (range) chain.setTextSelection(range);
    const inserted = chain.command(({ tr }) => {
        tr.replaceSelection(slice).scrollIntoView();
        return tr.docChanged;
    }).focus().run();
    if (inserted) {
        removeTextBlock(index);
        captureDraft();
    }
}

function setText(t: string) {
    if (agentMode.value) return;
    const previousText = promptText.value;
    promptText.value = t;
    pendingRestoredEditorJson = undefined;
    try {
        if (editor.value) {
            editor.value.commands.setContent(literalTextDoc(t), { emitUpdate: true });
        } else {
            composerRevision++;
            if (props.tabId) tabContentRevisions.set(props.tabId, (tabContentRevisions.get(props.tabId) ?? 0) + 1);
            if (t || previousText) noteDraftEdit(true);
            syncFallbackElementText(t);
            if (!restoringDraft.value) scheduleDraftCapture(props.tabId);
            if (t) void ensureEditorInitialized();
        }
    } catch {}
}
function focus() {
    if (editor.value) {
        editor.value.commands.focus('end');
    } else {
        pendingFocusAfterInit = true;
        fallbackEditorRef.value?.focus();
        void ensureEditorInitialized();
    }
}
function triggerSend(): Promise<SendResult> {
    return handleSend();
}
function sendText(text: string): Promise<SendResult> {
    return handleSend({}, text);
}
async function insertReference(reference: { id: string; source: 'document' | 'chat' | 'file'; label: string }, afterText = ''): Promise<boolean> {
    if (agentMode.value || !isMentionSourceEnabled(reference.source === 'chat' ? 'conversations' : 'documents')) return false;
    return insertIntoRestoredDraft(current => {
        if (!current.schema.nodes.mention) return false;
        return current.chain().focus('end').insertContent([
            { type: 'mention', attrs: reference }, { type: 'text', text: ` ${afterText}` },
        ]).run();
    });
}
async function attachToRestoredDraft(source: { file: File } | { reference: StoredAttachmentSource }): Promise<boolean> {
    if (agentMode.value) return false;
    const current = captureDraftOwner();
    const attachment = await processProgrammaticAttachment(source, async () => {
        await draftRestoration;
        return current();
    });
    if (!current() || attachment?.status !== 'ready') return false;
    captureDraft();
    return true;
}
function attachFile(file: File) {
    return attachToRestoredDraft({ file });
}
function attachStoredFile(reference: StoredAttachmentSource) {
    return attachToRestoredDraft({ reference });
}
async function attachMentionImage(id: string): Promise<void> {
    const initiatingTab = props.tabId;
    const initiatingEditor = editor.value;
    try {
        const origin = captureWorkspaceOperation({ subject: null, workspaceId: getActiveWorkspaceId() ?? 'local',
            threadId: 'mention-image', messageId: null, requestId: id, callId: id, abortSignal: new AbortController().signal });
        origin.assertCurrent();
        if (componentDisposed || props.tabId !== initiatingTab || editor.value !== initiatingEditor) return;
        await attachStoredFile({ id, workspaceId: origin.workspaceId, generation: origin.generation, kind: 'image' });
    } catch (error) {
        if (!componentDisposed && props.tabId === initiatingTab) {
            const description = error instanceof FileOriginalUnavailableError
                ? error.message : presentError(error, { fallbackMessage: 'Try again.' }).message;
            toast.add({ title: 'Could not attach image', description, color: 'error' });
        }
    }
}
function captureDraftOwner() {
    const owner = registeredInput;
    const tab = props.tabId;
    const generation = getWorkspaceGeneration();
    const revision = draftRestoreRevision;
    const scope = tabDrafts.scope();
    function current() {
        const active = tabDrafts.scope();
        return !componentDisposed && inputActive.value && !agentMode.value && tab === props.tabId &&
            owner === registeredInput && (owner
                ? owner.paneId === props.paneId && owner.tabId === tab && getPaneInputTabId(owner.paneId) === tab
                : !props.paneId) &&
            generation === getWorkspaceGeneration() && revision === draftRestoreRevision &&
            draftHydrated && !draftRestoreFailed && !restoringDraft.value &&
            scope.key === draftScope.key && scope.db === draftScope.db &&
            scope.key === active.key && scope.db === active.db;
    }
    return current;
}
async function insertIntoRestoredDraft(insert: (editor: Editor) => boolean): Promise<boolean> {
    if (agentMode.value || !registeredInput) return false;
    const current = captureDraftOwner();
    // An insert counts as typing and would otherwise supersede the unread draft.
    await draftRestoration;
    if (!current()) return false;
    await ensureEditorInitialized();
    if (!current() || !editor.value || editor.value.isDestroyed) return false;
    const inserted = insert(editor.value as Editor);
    if (inserted) captureDraft();
    return inserted;
}
async function appendWidgetPrompt(text: string) {
    await insertIntoRestoredDraft(current => {
        const chain = current.chain().focus('end', { scrollIntoView: false });
        if (!current.isEmpty) chain.insertContent({ type: 'paragraph' });
        return chain.insertContent({ type: 'text', text }).run();
    });
}
// Only the agent pane can put a prior message back in the private composer.
function reuseAgentText(text: string) {
    if (!agentMode.value) return;
    writeAgentDraft({
        text: [promptText.value, text].filter(Boolean).join('\n\n'),
        attachments: attachments.value,
        largeTexts: largeTextBlocks.value,
    });
    focus();
}

// Reviewing a native retry must never overwrite a draft or silently repeat work.
function reviewAgentRetry() {
    if (!agentMode.value || agentBlocked.value || !agentCommands.value?.some(command => command.name === 'retry')) return;
    if (hasSendableDraft.value) {
        toast.add({ title: 'Finish or clear your draft before retrying.', color: 'warning' });
        return;
    }
    agentComposer.reviewRetry();
}

defineExpose({ reviewAgentRetry, reuseAgentText, setText, focus, triggerSend, sendText, insertReference, attachFile, attachStoredFile, captureDraft,
    getSendOptions: () => ({
        model: selectedModel.value,
        modelVariant: modelVariant.value,
        thinking: thinkingEnabled.value && modelSupportsThinking.value,
        reasoningEffort: thinkingEnabled.value && modelSupportsThinking.value ? reasoningEffort.value ?? null : null,
    }),
});

let registeredInput: { paneId: string; tabId?: string } | undefined;
function canUseMediaTool(name: string) {
    return !!selectedModel.value && openRouterToolCapability(compatibilityModel.value) !== 'unsupported'
        && workspaceFilesAvailable() && effectiveToolsFor(selectedModel.value).some(tool => tool.function.name === name);
}
function registerOwnedInput() {
    // Pane plugins can't address an agent composer.
    if (!props.paneId || agentMode.value) return;
    registeredInput = { paneId: props.paneId, tabId: props.tabId };
    registerPaneInput(props.paneId, { tabId: props.tabId, canUseMediaTool, appendWidgetPrompt, setText, focus, triggerSend, sendText, insertReference, attachFile, attachStoredFile });
}
function unregisterOwnedInput() {
    const owner = registeredInput;
    registeredInput = undefined;
    if (owner && getPaneInputTabId(owner.paneId) === owner.tabId) unregisterPaneInput(owner.paneId);
}
onBeforeUnmount(unregisterOwnedInput);
// A cached (hidden) chat view must not receive input meant for the view now
// showing in its pane.
watch(inputActive, (active) => {
    if (!active) {
        unregisterOwnedInput();
    } else if (!componentDisposed && inputReady) {
        registerOwnedInput();
    }
}, { flush: 'sync' });
watch(agentMode, (agent) => {
    if (agent) unregisterOwnedInput();
    else if (!componentDisposed && inputReady && inputActive.value) registerOwnedInput();
}, { flush: 'sync' });

const handlePromptSelected = (id: string) => {
    promptSelectionRevision.value++;
    if (!props.threadId) emit('pending-prompt-selected', id);
};

// Emit live height via useResizeObserver (VueUse handles cleanup automatically)
import { useOnline, useResizeObserver } from '@vueuse/core';
import { useTouchActivation } from '~/composables/ui/useTouchActivation';

const componentRootRef = ref<HTMLElement | null>(null);
let lastHeight: number | null = null;
let pendingHeight: number | null = null;
let resizeFrame: number | null = null;
onBeforeUnmount(() => {
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
});

const readEntryHeight = (entry: ResizeObserverEntry): number | null => {
    const target = entry.target as HTMLElement;
    const borderSize = Array.isArray(entry.borderBoxSize)
        ? entry.borderBoxSize[0]
        : entry.borderBoxSize;
    if (borderSize && typeof borderSize.blockSize === 'number') {
        return borderSize.blockSize;
    }
    if (entry.contentRect && typeof entry.contentRect.height === 'number') {
        return entry.contentRect.height;
    }
    // Fallback – should rarely run, but keeps behavior consistent if box sizes unavailable
    return target?.offsetHeight ?? null;
};

onMounted(() => {
    dropZoneRef.value = composerShell.value?.rootElement ?? null;
    const inst = getCurrentInstance();
    const rootEl = inst?.proxy?.$el;
    // Hydration-mismatch recovery can leave $el pointing at a bare text
    // node; ResizeObserver only accepts Element targets, so fall back to
    // the composer shell's root element in that case.
    componentRootRef.value =
        rootEl instanceof HTMLElement
            ? rootEl
            : (composerShell.value?.rootElement ?? null);
    // Seed chat padding before the parent mounts its message scroller. The
    // observer reports later edits and responsive changes. A blank chat has no
    // scroller to seed, so it does not force a layout inside the mount.
    const initialHeight = props.threadId ? componentRootRef.value?.offsetHeight : 0;
    if (initialHeight) {
        lastHeight = initialHeight;
        emit('resize', { height: initialHeight });
    }
});

if (import.meta.client) {
    useResizeObserver(componentRootRef, (entries) => {
        const entry = entries[0];
        if (!entry) return;
        const nextHeight = readEntryHeight(entry);
        if (nextHeight == null) return;
        // Round to whole px so we don't emit micro-deltas that cause extra renders
        const normalized = Math.round(nextHeight);
        pendingHeight = normalized;
        if (resizeFrame !== null) return;
        // Parent scroll padding changes layout. Commit outside the observer's
        // delivery cycle so measuring the composer cannot cause a resize loop.
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            if (pendingHeight === null || lastHeight === pendingHeight) return;
            lastHeight = pendingHeight;
            emit('resize', { height: pendingHeight });
        });
    });
}
</script>

<!-- Keep the external block at index zero. Vite's standalone style transform
     has only one descriptor when Vitest loads this stylesheet independently. -->
<style scoped src="./ChatInputDropper.css"></style>

<style>
/* Attach, Send and Stop keep their painted size and take taps over 44px on touch screens. In the
   base layer so it beats every theme's own hit area. The margins keep neighbours from overlapping. */
@media (pointer: coarse) {
    @layer base {
        .chat-input-main { --composer-hit: calc(44px / var(--app-ui-zoom, 1)); }
        .chat-input-main .chat-input-attachment-btn > button::before,
        .chat-input-main .chat-input-send-btn::before,
        .chat-input-main .chat-input-stop-btn::before {
            width: auto !important;
            height: auto !important;
            transform: none !important;
            inset-block: calc((100% - var(--composer-hit)) / 2) !important;
            inset-inline: calc((100% - var(--composer-hit)) / 2) !important;
        }
        /* The composer's edge clips the start side, so Attach reaches towards Settings instead. */
        .chat-input-main .chat-input-attachment-btn { margin-inline-end: 0.3125rem; }
        .chat-input-main .chat-input-attachment-btn > button::before {
            inset-inline: calc(100% + 7px - var(--composer-hit)) -7px !important;
        }
        .chat-input-main .chat-input-bottom-controls-right > * + .or3-view-stack { margin-inline-start: 0.25rem; }
        .chat-input-main .chat-input-bottom-controls-right > .chat-input-stop-btn {
            margin-inline: 0.25rem 0.75rem !important;
        }
    }
}
@layer utilities {
    .chat-input-main .passage-quote-button {
        display: inline-grid;
        place-items: center;
        box-sizing: border-box;
        flex: none;
        /* Themes can give text buttons a taller minimum than icon buttons. */
        width: var(--passage-button-size) !important;
        height: var(--passage-button-size) !important;
        min-width: var(--passage-button-size) !important;
        min-height: var(--passage-button-size) !important;
        padding: 0 !important;
        border-radius: 50% !important;
    }
}
.chat-input-main .passage-quote-button {
    --passage-button-size: 34px;
    margin-inline: 5px;
    color: var(--md-on-surface-variant);
    background: var(--md-surface-variant);
    position: relative;
}
.chat-composer-shell.chat-input-main:has(> .agent-commands) { overflow: visible; }
.chat-input-main .passage-quote-button::before { content: ''; position: absolute; inset: -5px; }
::highlight(or3-passage) { background-color: color-mix(in srgb, var(--md-primary) 32%, transparent); }
.passage-popover {
    position: fixed;
    z-index: 60;
    padding: .15rem;
    zoom: calc(1 / var(--app-ui-zoom, 1));
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    border-radius: var(--md-border-radius-large);
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: var(--app-elevation-medium, none);
}
.passage-trigger {
    display: inline-flex; align-items: center; justify-content: center;
    padding: .45rem .75rem; font-size: .875rem; font-weight: 400; cursor: pointer;
}
.passage-popover, .passage-reply button {
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease),
        border-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}
.passage-reply input::placeholder { color: var(--md-on-surface-variant); }
.passage-trigger:hover { background: var(--md-surface-hover); }
.passage-trigger:active { background: var(--md-surface-active); }
.passage-trigger:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: var(--app-focus-ring-offset); }
.passage-popover--reply {
    width: min(21rem, calc(100vw - 16px));
    padding: .8rem .65rem .45rem .95rem;
}
.passage-excerpt {
    display: -webkit-box;
    margin: 0 .25rem .45rem 0;
    padding-inline-start: .65rem;
    overflow: hidden;
    border-inline-start: 2px solid var(--md-outline-variant);
    color: var(--md-on-surface-variant);
    font-size: .875rem;
    line-height: 1.4;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}
.passage-reply { display: flex; align-items: center; gap: .5rem; }
.passage-reply input {
    flex: 1; min-width: 0; padding: .35rem 0; border: 0; background: transparent; font: inherit;
}
.passage-reply input:focus { outline: none !important; box-shadow: none; }
.passage-reply input:focus-visible {
    box-shadow: inset 0 -1px var(--md-outline);
}
.passage-reply button {
    display: grid; place-items: center; width: 2rem; height: 2rem; border-radius: var(--md-border-radius-small);
    color: var(--md-on-surface-variant);
}
.passage-reply button:hover, .passage-reply button:focus-visible { background: var(--md-surface-container-high); }
</style>
