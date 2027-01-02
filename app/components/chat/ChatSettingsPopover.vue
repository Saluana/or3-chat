<template>
    <div
        ref="root"
        :class="[
            'chat-settings-popover flex flex-col',
            sheet ? 'chat-settings-popover--sheet' : 'w-[360px] max-w-[calc(100vw-1.5rem)]',
            containerProps?.class || '',
        ]"
        :data-theme-target="containerProps?.['data-theme-target']"
        :data-theme-matches="containerProps?.['data-theme-matches']"
        :style="showAgentSettings ? undefined : rootStyle"
    >
        <!-- Agent threads get their own view in the same popover or sheet. -->
        <AgentChatSettingsView v-if="showAgentSettings" :thread-id="agentThread?.id ?? threadId"
            :binding="agentBinding" :thread="agentThread" :sheet="sheet" @close="emit('close')"
            @new-thread="emit('new-agent-thread', $event)" />
        <template v-else>
        <header class="chat-settings-header">
            <button
                v-if="subView"
                ref="backButton"
                type="button"
                class="chat-settings-back"
                :aria-label="backLabel"
                @click="backToSettings"
            >
                <UIcon :name="iconChevronLeft" class="size-4" />
            </button>
            <h2 class="chat-settings-title" :aria-hidden="sheet && !subView ? true : undefined">
                {{ viewTitle }}
            </h2>
            <!-- Library pages hand off to their full modal from the header. -->
            <template v-for="action in headerActions" :key="action.label">
                <UTooltip :text="action.label" :delay-duration="300">
                    <UButton
                        v-bind="headerActionButtonProps"
                        class="chat-settings-header-action"
                        type="button"
                        :aria-label="action.label"
                        @click="action.run"
                    >
                        <UIcon :name="action.icon" class="size-4" />
                    </UButton>
                </UTooltip>
            </template>
            <UButton
                v-bind="closeButtonProps"
                class="chat-settings-close"
                type="button"
                aria-label="Close chat settings"
                @click="emit('close')"
            >
                <UIcon :name="iconClose" class="size-4" />
            </UButton>
            <p v-if="toolsView && toolsSubtitle" class="chat-settings-subtitle">{{ toolsSubtitle }}</p>
        </header>

        <p v-if="toolPreferences.error.value" role="alert" class="px-4 py-2 text-sm text-error">{{ toolPreferences.error.value }}</p>
        <div class="chat-settings-views" :class="{ 'is-back': navigatingBack }">
        <Transition name="chat-settings-view">
        <div
            v-show="!subView"
            class="chat-settings-body"
            :inert="Boolean(subView)"
        >
            <section class="chat-settings-section">
                <h3 class="chat-settings-heading">Chat</h3>
                <div class="chat-settings-group">
                    <!-- Model and prompt rows open their pickers inside this panel. -->
                    <button
                        v-if="isMobile || !containerWidth || containerWidth <= 400"
                        type="button"
                        aria-label="Current model"
                        :aria-describedby="modelLabelId"
                        class="chat-settings-model-trigger"
                        :disabled="loading"
                        @touchstart.passive="openModelTouch.onTouchstart"
                        @touchmove.passive="openModelTouch.onTouchmove"
                        @touchcancel="openModelTouch.onTouchcancel"
                        @touchend="openModelTouch.onTouchend($event, undefined)"
                        @click="openLibraryPage('models')"
                    >
                        <span class="chat-settings-icon" aria-hidden="true">
                            <ModelCatalogProviderLogo :slug="selectedProviderSlug" :size="18" />
                        </span>
                        <span class="chat-settings-row-copy min-w-0">
                            <span :id="modelLabelId" class="chat-settings-row-title truncate">
                                {{ selectedModelLabel }}
                            </span>
                            <span class="chat-settings-row-description truncate">
                                Also sets the default model
                            </span>
                        </span>
                        <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" aria-hidden="true" />
                    </button>

                    <button
                        type="button"
                        aria-label="System prompt for this chat"
                        :aria-describedby="promptLabelId"
                        class="chat-settings-model-trigger"
                        :disabled="loading || promptLoading"
                        @click="openLibraryPage('prompts')"
                    >
                        <span class="chat-settings-icon" aria-hidden="true">
                            <UIcon :name="iconSystemPrompt" class="size-4" />
                        </span>
                        <span class="chat-settings-row-copy min-w-0">
                            <span :id="promptLabelId" class="chat-settings-row-title truncate">
                                {{ selectedPromptLabel }}
                            </span>
                            <span class="chat-settings-row-description truncate">
                                System prompt for this chat
                            </span>
                        </span>
                        <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" aria-hidden="true" />
                    </button>
                </div>

                <UButton
                    v-if="threadId && modelInherited === false"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    class="self-start"
                    :disabled="loading || streaming"
                    :label="projectModelDefault ? 'Use project default' : 'Use default model'"
                    @click="emit('use-default-model')"
                />
                <p v-if="promptError" class="m-0 px-1.5 text-xs text-error" role="alert">
                    {{ promptError }}
                </p>
            </section>

            <section v-if="contextState" class="chat-settings-section">
                <h3 class="chat-settings-heading">Memory</h3>
                <ChatMemorySettings :state="contextState" :thread-id="threadId"
                    :compaction-state="compactionState" :blocked-reason="compactionBlockedReason"
                    @compact="emit('compact')" @cancel="emit('cancel-compaction')"
                    @close="emit('close')" @expand="holdMemoryHeight" @collapsed="memoryHeight = undefined" />
            </section>

            <section class="chat-settings-section">
                <h3 class="chat-settings-heading">Preferences</h3>
                <div class="chat-settings-group">
                    <div v-if="variantItems.length" class="chat-settings-row-item">
                        <USelectMenu
                            v-model="modelVariant"
                            :items="variantItems"
                            value-key="value"
                            :search-input="false"
                            :disabled="loading || streaming || openAiSelected"
                            aria-label="Model variant"
                            class="chat-settings-row-trigger ring-0! border-0 bg-transparent"
                            :ui="selectMenuUi"
                        >
                            <template #default="{ open }">
                                <span class="chat-settings-icon" aria-hidden="true">
                                    <UIcon
                                        :name="iconVariantSettings"
                                        class="size-4"
                                    />
                                </span>
                                <span class="chat-settings-row-title">
                                    Model variant
                                </span>
                                <span class="chat-settings-option-value">
                                    {{ activeVariantLabel }}
                                </span>
                                <UIcon
                                    :name="iconChevronDown"
                                    class="chat-settings-option-chevron size-4 shrink-0"
                                    :class="{ 'is-open': open }"
                                    aria-hidden="true"
                                />
                            </template>
                        </USelectMenu>
                    </div>

                    <div v-if="thinkingSupported" class="chat-settings-row-item">
                        <USelectMenu
                            v-model="thinkingSelection"
                            :items="thinkingItems"
                            value-key="value"
                            :search-input="false"
                            :disabled="loading || streaming"
                            aria-label="Thinking level"
                            class="chat-settings-row-trigger ring-0! border-0 bg-transparent"
                            :ui="selectMenuUi"
                        >
                            <template #default="{ open }">
                                <span class="chat-settings-icon" aria-hidden="true">
                                    <UIcon :name="iconReasoning" class="size-4" />
                                </span>
                                <span class="chat-settings-row-title">
                                    Thinking
                                </span>
                                <span class="chat-settings-option-value">
                                    {{ thinkingValueLabel }}
                                </span>
                                <UIcon
                                    :name="iconChevronDown"
                                    class="chat-settings-option-chevron size-4 shrink-0"
                                    :class="{ 'is-open': open }"
                                    aria-hidden="true"
                                />
                            </template>
                        </USelectMenu>
                    </div>
                    <div v-if="remoteChat && registeredTools.length" class="chat-settings-row-item">
                        <span class="chat-settings-icon" aria-hidden="true"><UIcon :name="iconToolWrench" class="size-4" /></span>
                        <span class="chat-settings-row-title">Plugin tools</span>
                        <span class="chat-settings-option-value">Available on the Mac</span>
                    </div>
                    <div v-else-if="!remoteChat && (registeredTools.length || chatConnectors.connectors.value.length)"
                        class="chat-settings-row-item chat-settings-tools-entry">
                        <button ref="toolsButton" type="button" class="chat-settings-row-trigger" @click="openTools">
                            <span class="chat-settings-icon" aria-hidden="true"><UIcon :name="iconToolWrench" class="size-4" /></span>
                            <span class="chat-settings-row-title">Plugins &amp; Connectors</span>
                            <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" aria-hidden="true" />
                        </button>
                        <USwitch class="chat-settings-control chat-settings-tools-master" color="primary" size="sm"
                            aria-label="Use plugins and connectors in this chat"
                            :model-value="(registeredTools.length > 0 && toolPreferences.preferences.value.enabled)
                                || (chatConnectors.connectors.value.length > 0 && connectorsEnabled)"
                            :disabled="connectorControlsDisabled"
                            @update:model-value="toolPreferences.setAllEnabled"
                        />
                    </div>
                </div>
            </section>

            <nav class="chat-settings-section" aria-label="Library">
                <h3 class="chat-settings-heading" aria-hidden="true">Library</h3>
                <div class="chat-settings-group">
                    <UButton
                        v-bind="systemPromptsButtonProps"
                        class="chat-settings-popover-button chat-settings-nav-button px-3.5!"
                        @click="emit('open-system-prompts', 'home')"
                    >
                        <span class="chat-settings-icon" aria-hidden="true">
                            <UIcon :name="iconSystemPrompt" class="size-4" />
                        </span>
                        <span class="chat-settings-row-copy">
                            <span class="chat-settings-row-title">
                                System prompts
                            </span>
                            <span class="chat-settings-row-description">
                                Pick, search, and manage prompts.
                            </span>
                        </span>
                        <UIcon
                            :name="iconOpenExternal"
                            class="chat-settings-option-chevron size-4 shrink-0"
                            aria-hidden="true"
                        />
                    </UButton>
                    <UButton
                        v-bind="modelCatalogButtonProps"
                        class="chat-settings-popover-button chat-settings-nav-button px-3.5!"
                        @click="emit('open-model-catalog')"
                    >
                        <span class="chat-settings-icon" aria-hidden="true">
                            <UIcon :name="iconModelCatalog" class="size-4" />
                        </span>
                        <span class="chat-settings-row-copy">
                            <span class="chat-settings-row-title">
                                Model catalog
                            </span>
                            <span class="chat-settings-row-description">
                                Browse and compare available models.
                            </span>
                        </span>
                        <UIcon
                            :name="iconOpenExternal"
                            class="chat-settings-option-chevron size-4 shrink-0"
                            aria-hidden="true"
                        />
                    </UButton>
                    <button
                        type="button"
                        aria-label="Saved drafts"
                        class="chat-settings-model-trigger"
                        @click="openLibraryPage('drafts')"
                    >
                        <span class="chat-settings-icon" aria-hidden="true">
                            <UIcon :name="iconHistory" class="size-4" />
                        </span>
                        <span class="chat-settings-row-copy">
                            <span class="chat-settings-row-title">Saved drafts</span>
                            <span class="chat-settings-row-description">Review older copies in this browser.</span>
                        </span>
                        <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" aria-hidden="true" />
                    </button>
                </div>
            </nav>
        </div>
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <ChatSettingsModelsPage
            v-if="libraryPage === 'models'"
            sets-chat-default
            :selected-model="selectedModel"
            :detail-id="detailModelId"
            :disabled="loading"
            @select="selectModelFromPage"
            @open-detail="openModelDetail"
        />
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <div v-if="libraryPage === 'drafts'" class="chat-settings-body">
            <ChatSettingsDraftsPage :restore-version="props.restoreVersion" />
        </div>
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <div v-if="libraryPage === 'prompts'" class="chat-settings-prompt-view">
            <ChatSettingsPromptsPage
            :prompts="prompts"
            :selection="promptSelection"
            :default-prompt-id="defaultPromptId"
            :disabled="loading || streaming || promptSaving || promptLoading"
            :loading="promptLoading"
            @select="selectPromptFromPage"
            @edit-prompt="(id: string) => emit('open-system-prompts', 'edit', id)"
        />
        <p v-if="libraryPage === 'prompts' && promptError" class="m-0 px-4 pb-2 text-xs text-error" role="alert">
            {{ promptError }}
        </p>
        </div>
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <div v-if="toolsView && !activeGroup && !activeConnector" class="chat-settings-body">
            <!-- Tool categories open a dedicated view with one scroll area. -->
            <section
                v-if="registeredTools.length > 0"
                class="chat-settings-section"
                :aria-labelledby="`${categoryIdPrefix}-chat-settings-tools-label`"
            >
                <div class="chat-settings-section-heading">
                    <span :id="`${categoryIdPrefix}-chat-settings-tools-label`" class="chat-settings-heading">Plugins</span>
                    <span class="chat-settings-section-count">{{ registeredTools.length }}</span>
                </div>
                <div class="chat-settings-group">
                    <div class="chat-settings-switch-row">
                        <div class="chat-settings-row-copy">
                            <label :for="`${categoryIdPrefix}-chat-plugins-enabled`" class="chat-settings-row-title">Use plugins in this chat</label>
                        </div>
                        <USwitch
                            :id="`${categoryIdPrefix}-chat-plugins-enabled`"
                            class="chat-settings-control"
                            color="primary"
                            size="sm"
                            :model-value="toolPreferences.preferences.value.enabled"
                            :disabled="toolControlsDisabled"
                            @update:model-value="toolPreferences.setEnabled"
                        />
                    </div>
                    <button
                        v-for="group in groupedToolCategories"
                        :key="group.category"
                        :id="categoryButtonId(group.category)"
                        type="button"
                        class="chat-settings-tool-category"
                        @click="openToolCategory(group.category)"
                    >
                        <span class="min-w-0">
                            <span class="chat-settings-row-title truncate">
                                {{ getCategoryLabel(group.category) }}
                            </span>
                            <span
                                v-if="getCategorySubtitle(group.category)"
                                class="chat-settings-row-description truncate"
                            >
                                {{ getCategorySubtitle(group.category) }}
                            </span>
                        </span>
                        <span class="flex shrink-0 items-center gap-2 self-center">
                            <span class="chat-settings-section-count">{{ group.tools.length }}</span>
                            <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" />
                        </span>
                    </button>
                </div>
            </section>
            <section
                v-if="chatConnectors.connectors.value.length"
                class="chat-settings-section"
                :aria-labelledby="`${categoryIdPrefix}-connectors-label`"
            >
                <div class="chat-settings-section-heading">
                    <span :id="`${categoryIdPrefix}-connectors-label`" class="chat-settings-heading">Connectors</span>
                </div>
                <p v-if="chatConnectors.error.value" role="alert" class="m-0 text-xs text-error">{{ chatConnectors.error.value }}</p>
                <div class="chat-settings-group">
                    <div class="chat-settings-switch-row">
                        <div class="chat-settings-row-copy">
                            <label :for="categoryIdPrefix + '-connectors-enabled'" class="chat-settings-row-title">Use connectors in this chat</label>
                        </div>
                        <USwitch
                            :id="categoryIdPrefix + '-connectors-enabled'"
                            class="chat-settings-control"
                            color="primary"
                            size="sm"
                            :model-value="connectorsEnabled"
                            :disabled="connectorControlsDisabled"
                            @update:model-value="toolPreferences.setConnectorsEnabled"
                        />
                    </div>
                    <div v-for="connector in pickerRows" :id="`${categoryIdPrefix}-chat-connector-row-${connector.id}`" :key="connector.id">
                        <!-- A connector that needs attention opens its own page; the list stays name, status and switch. -->
                        <button v-if="needsAttention(connector)" :id="connectorButtonId(connector.id)" type="button"
                            class="chat-settings-tool-category chat-settings-connector-link" @click="openConnector(connector.id)">
                            <span class="chat-settings-icon" aria-hidden="true"><UIcon :name="iconConnector" class="size-4" /></span>
                            <span class="min-w-0 flex-1">
                                <span class="chat-settings-row-title block truncate">{{ connector.name }}</span>
                                <span class="chat-settings-row-description block truncate">{{ connectorStatusLine(connector) }}</span>
                            </span>
                            <UIcon :name="iconChevronRight" class="chat-settings-option-chevron size-4 shrink-0" aria-hidden="true" />
                        </button>
                        <div v-else class="chat-settings-tool-row">
                            <span class="chat-settings-icon" aria-hidden="true"><UIcon :name="iconConnector" class="size-4" /></span>
                            <label :for="`${categoryIdPrefix}-chat-connector-${connector.id}`" class="chat-settings-row-copy">
                                <span class="chat-settings-row-title">{{ connector.name }}</span>
                                <span :id="`${categoryIdPrefix}-chat-connector-desc-${connector.id}`" class="chat-settings-row-description">
                                    {{ connectorStatusLine(connector) }}
                                    <span v-if="connector.account" class="block wrap-anywhere">Signed in as {{ connector.account }}</span>
                                </span>
                            </label>
                            <USwitch
                                :id="`${categoryIdPrefix}-chat-connector-${connector.id}`"
                                class="chat-settings-control"
                                color="primary"
                                size="sm"
                                :model-value="connector.selected"
                                :aria-label="`Use ${connector.name} in this chat`"
                                :aria-describedby="`${categoryIdPrefix}-chat-connector-desc-${connector.id}`"
                                :disabled="connectorSwitchDisabled(connector)"
                                @update:model-value="(on: boolean) => toggleConnector(connector, on)"
                            />
                        </div>
                    </div>
                </div>
            </section>
        </div>
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <div v-if="activeConnector" class="chat-settings-body">
            <p v-if="chatConnectors.error.value" role="alert" class="m-0 text-xs text-error">{{ chatConnectors.error.value }}</p>
            <div class="chat-settings-group">
                <div class="chat-settings-tool-row">
                    <span class="chat-settings-icon" aria-hidden="true"><UIcon :name="iconConnector" class="size-4" /></span>
                    <label :for="`${categoryIdPrefix}-chat-connector-${activeConnector.id}`" class="chat-settings-row-copy">
                        <span class="chat-settings-row-title">Use in this chat</span>
                        <span :id="`${categoryIdPrefix}-chat-connector-desc-${activeConnector.id}`" class="chat-settings-row-description">
                            {{ connectorStatusLine(activeConnector) }}
                        </span>
                    </label>
                    <USwitch
                        :id="`${categoryIdPrefix}-chat-connector-${activeConnector.id}`"
                        class="chat-settings-control"
                        color="primary"
                        size="sm"
                        :model-value="activeConnector.selected"
                        :aria-label="`Use ${activeConnector.name} in this chat`"
                        :aria-describedby="`${categoryIdPrefix}-chat-connector-desc-${activeConnector.id}`"
                        :disabled="connectorSwitchDisabled(activeConnector)"
                        @update:model-value="(on: boolean) => toggleConnector(activeConnector!, on)"
                    />
                </div>
            </div>
            <section v-if="needsAttention(activeConnector)" class="chat-settings-section"
                :aria-labelledby="`${categoryIdPrefix}-connector-fix-label`">
                <div class="chat-settings-section-heading">
                    <span :id="`${categoryIdPrefix}-connector-fix-label`" class="chat-settings-heading">
                        {{ activeConnector.status === 'needs-key' ? 'Key' : 'Connection' }}
                    </span>
                </div>
                <div class="chat-settings-connector-panel">
                    <p class="chat-settings-connector-note">{{ connectorHelp(activeConnector) }}</p>
                    <ConnectorKeyForm :connector="activeConnector" @leave="focusConnectorSwitch(activeConnectorId)" />
                </div>
            </section>
        </div>
        </Transition>
        <Transition name="chat-settings-view" @before-leave="makeLeavingInert">
        <div v-if="activeGroup" class="chat-settings-body">
            <div class="chat-settings-bulk-row">
                <div class="chat-settings-row-copy">
                    <label :for="`${categoryIdPrefix}-chat-tools-all`" class="chat-settings-row-title">
                        Select all
                    </label>
                    <span
                        :id="`${categoryIdPrefix}-chat-tools-enabled-count`"
                        class="chat-settings-row-description"
                    >
                        {{ enabledGroupToolCount }} of {{ activeGroup.tools.length }} selected
                    </span>
                </div>
                <USwitch
                    :id="`${categoryIdPrefix}-chat-tools-all`"
                    class="chat-settings-control"
                    color="primary"
                    size="sm"
                    :model-value="allGroupToolsEnabled"
                    :aria-describedby="`${categoryIdPrefix}-chat-tools-enabled-count`"
                    :disabled="toolControlsDisabled"
                    @update:model-value="setGroupToolsEnabled"
                />
            </div>
            <div class="chat-settings-group">
                <div
                    v-for="tool in activeGroup.tools"
                    :key="tool.name"
                    class="chat-settings-popover-tool chat-settings-tool-row"
                >
                    <span
                        class="chat-settings-icon"
                        aria-hidden="true"
                    >
                        <UIcon
                            :name="
                                tool.definition.ui?.icon ||
                                iconToolWrench
                            "
                            class="size-4"
                        />
                    </span>
                    <label
                        :for="`${categoryIdPrefix}-chat-tool-${tool.name}`"
                        class="chat-settings-row-copy"
                    >
                        <span class="chat-settings-row-title">
                            {{
                                tool.definition.ui?.label ||
                                tool.definition.function.name.replace(/[_-]+/g, ' ')
                            }}
                        </span>
                        <span
                            v-if="tool.openRouterOnly || tool.definition.ui?.descriptionHint"
                            :id="`${categoryIdPrefix}-tool-desc-${tool.name}`"
                            class="chat-settings-popover-tool-description chat-settings-row-description"
                        >
                            {{ tool.openRouterOnly ? 'Available with OpenRouter models' : tool.definition.ui?.descriptionHint }}
                        </span>
                    </label>
                    <USwitch
                        :id="`${categoryIdPrefix}-chat-tool-${tool.name}`"
                        v-bind="
                            getToolSwitchProps(tool.name)
                        "
                        class="chat-settings-control"
                        :model-value="tool.enabledValue"
                        :aria-label="`Enable ${
                            tool.definition.ui?.label ||
                            tool.definition.function.name.replace(/[_-]+/g, ' ')
                        }`"
                        :aria-describedby="tool.openRouterOnly || tool.definition.ui?.descriptionHint ? `${categoryIdPrefix}-tool-desc-${tool.name}` : undefined"
                        :disabled="toolControlsDisabled || tool.openRouterOnly"
                        @update:model-value="(val: boolean) => toolPreferences.setTools({ [tool.name]: val })"
                    />
                </div>
            </div>
        </div>
        </Transition>
        </div>
        </template>
    </div>
</template>

<script setup lang="ts">
import { useTouchActivation } from '~/composables/ui/useTouchActivation';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { isChatToolSelected } from '~/utils/chat/tool-registry';
import { makeLeavingInert } from '~/utils/motion';
import ChatMemorySettings from './ChatMemorySettings.vue';
import AgentChatSettingsView from '~/components/agents/AgentChatSettingsView.vue';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { isMicrosoftLearn, microsoftLearn } from '~/utils/connectors/preset';
import { connectorStatusBadge, savedSignInsFirst } from '~/components/connectors/connector-status';
import ConnectorKeyForm from '~/components/connectors/ConnectorKeyForm.vue';
import { useChatConnectors } from '~/composables/connectors/useConnectors';
import { computed, nextTick, onScopeDispose, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { isRemoteAccess } from '~/utils/remote-access';
import { useToolRegistry } from '~/utils/chat/tools-public';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { OPENROUTER_OPTION_DESCRIPTORS } from '~~/shared/openrouter/model-variants';
import type { ModelOptionDescriptor } from '~~/shared/ai/types';
import { modelNickname } from '~~/shared/ai/workspace-models';
import { useWorkspaceModels } from '~/composables/chat/useWorkspaceModels';
import { modelIdentity } from '~~/shared/ai/model-catalog';
import { formatModelName, getProviderSlug } from '~/utils/modelCatalog';
import { useModelStore } from '~/composables/chat/useModelStore';
import { useModelVariantItems } from '~/composables/chat/useModelVariantItems';
import { isOpenAiModel } from '~~/shared/openai/models';
import { isOpenRouterOnlyTool } from '~/utils/chat/useAi-internal/delegationPolicy';
import { listPrompts, type PromptRecord } from '~/db/prompts';
import { getThreadSystemPrompt, updateThreadSystemPrompt } from '~/db/threads';
import { useDefaultPrompt } from '~/composables/chat/useDefaultPrompt';
import {
    getPanePendingPrompt,
    setPanePendingPrompt,
} from '~/composables/core/usePanePrompt';
import {
    DEFAULT_PROMPT_SELECTION,
    DISABLED_PROMPT_SELECTION,
} from '~/utils/chat/prompt-utils';
import { isMobile } from '~/state/global';
import ModelCatalogProviderLogo from '~/components/modal/model-catalog/ModelCatalogProviderLogo.vue';
import ChatSettingsDraftsPage from './ChatSettingsDraftsPage.vue';
import ChatSettingsModelsPage from './ChatSettingsModelsPage.vue';
import { useButtonOverrides } from '~/composables/useTypedThemeOverrides';
import { SETTINGS_LIBRARY_THEME_IDS } from '~/composables/chat/useSettingsLibraryTheme';
import ChatSettingsPromptsPage from './ChatSettingsPromptsPage.vue';
import {
    applyThinkingSelection,
    getReasoningEffortDescription,
    OPENROUTER_REASONING_EFFORTS,
    resolveThinkingSelection,
    THINKING_BASIC,
    THINKING_DISABLED,
    type OpenRouterReasoningEffort,
} from '~~/shared/openrouter/reasoning';

void ensureDeferredBootGroup('tools');

const props = defineProps<{
    restoreVersion?: (row: import('~/db/client').WorkspaceDraftVersionRow) => Promise<void>;
    sheet?: boolean;
    containerWidth?: number;
    loading?: boolean;
    streaming?: boolean;
    thinkingSupported?: boolean;
    reasoningEfforts?: string[];
    /** Model's default effort, so the picker matches the request. */
    reasoningDefaultEffort?: string;
    threadId?: string;
    modelInherited?: boolean;
    projectModelDefault?: boolean;
    paneId?: string;
    toolPreferences?: ReturnType<typeof useChatToolPreferences>;
    promptSelectionRevision?: number;
    contextState?: ReturnType<typeof import('~/composables/chat/useContextPreview').useContextPreview>['state']['value'];
    compactionState?: import('~/composables/chat/useThreadCompaction').ThreadCompactionState;
    compactionBlockedReason?: string;
    variantOptions?: readonly ModelOptionDescriptor[];
    /** Connector whose row should open and take focus. */
    focusConnector?: string | null;
    /** Override the agent resolved from the trusted session. */
    agentBinding?: import('~~/shared/agents/types').AgentBinding;
    agentThread?: import('~~/shared/agents/types').AgentThread;
}>();

const emit = defineEmits<{
    (e: 'close'): void;
    (e: 'connector-starter', text?: string): void;
    (e: 'use-default-model'): void;
    (e: 'compact' | 'cancel-compaction'): void;
    (e: 'open-system-prompts', mode: 'home' | 'new' | 'edit', promptId?: string): void;
    (e: 'open-model-catalog'): void;
    (e: 'pending-prompt-selected', id: string): void;
    (e: 'prompt-selected', id: string): void;
    (e: 'new-agent-thread', threadId: string): void;
}>();

const agentIsolation = useAgentThreadIsolation(() => props.threadId);
const showAgentSettings = computed(() =>
    Boolean(props.agentBinding || props.agentThread) || agentIsolation.isAgent.value);

// Tool Registry
const remoteChat = isRemoteAccess();
const toolRegistry = useToolRegistry();
const toolPreferences = props.toolPreferences ?? useChatToolPreferences({
    threadId: () => props.threadId, draftId: () => props.paneId,
});
const toolControlsDisabled = computed(() => props.loading || props.streaming || !toolPreferences.ready.value || toolPreferences.saving.value);
const chatConnectors = useChatConnectors({ threadId: () => props.threadId, draftId: () => props.paneId }, toolPreferences);
const connectorsEnabled = computed(() => toolPreferences.preferences.value.connectorsEnabled !== false);
const connectorControlsDisabled = computed(() => toolControlsDisabled.value || chatConnectors.saving.value);
type PickerConnector = (typeof chatConnectors.connectors.value)[number];
const pickerRows = computed(() => savedSignInsFirst(chatConnectors.connectors.value));
let disposed = false;
onScopeDispose(() => { disposed = true; });

async function toggleConnector(connector: PickerConnector, on: boolean) {
    const { threadId, paneId } = props;
    await chatConnectors.setEnabled(connector.id, on);
    if (disposed || props.threadId !== threadId || props.paneId !== paneId || !isMicrosoftLearn(connector)) return;
    const current = pickerRows.value.find(item => item.id === connector.id);
    if (current?.selected === on && current.revision === connector.revision && isMicrosoftLearn(current))
        emit('connector-starter', on ? microsoftLearn.starter : undefined);
}

const activeConnectorId = ref<string | null>(null);
const activeConnector = computed(() => toolsView.value && activeConnectorId.value
    ? pickerRows.value.find(item => item.id === activeConnectorId.value) ?? null : null);
const iconConnector = useIcon('connectors.connector');
const attentionStatuses = new Set(['needs-key', 'disconnected', 'temporary-failure', 'sign-in-expired', 'vault-unavailable']);
const needsAttention = (connector: PickerConnector) => !connector.disconnectPending && attentionStatuses.has(connector.status);
const connectorButtonId = (id: string) => `${categoryIdPrefix}-chat-connector-open-${id}`;
const connectorSwitchDisabled = (connector: PickerConnector) => props.loading || props.streaming || !chatConnectors.ready.value
    || chatConnectors.saving.value || !connectorsEnabled.value || (!connector.selected && !connector.canEnable);

async function openConnector(id: string) {
    activeConnectorId.value = id;
    navigatingBack.value = false;
    if (!lockedHeight.value) lockedHeight.value = root.value?.offsetHeight;
    await nextTick();
    backButton.value?.focus();
}

function connectorHelp(connector: PickerConnector) {
    if (connector.status === 'needs-key') return connector.cloud
        ? `${connector.name} needs your key. It’s saved securely for your account.`
        : `${connector.name} needs your key. It’s kept only while this tab is open.`;
    if (connector.status === 'sign-in-expired') return `Your sign-in to ${connector.name} expired. Sign in again to keep using it.`;
    if (connector.status === 'vault-unavailable') return 'Saved sign-ins are unavailable right now. Try again in a moment.';
    if (connector.status === 'temporary-failure') return `${connector.name} didn’t respond. Try again, or check it in Dashboard → Connectors.`;
    return `${connector.name} is disconnected. Reconnect to use it in chats.`;
}

function connectorStatusLine(connector: PickerConnector) {
    if (connector.status === 'needs-key') return 'Needs your key';
    if (connector.status === 'untested') return 'Test it in Dashboard → Connectors';
    if (connector.status !== 'ready') return connectorStatusBadge[connector.status].label;
    if (!connector.canEnable) return 'Choose what it can do in Dashboard → Connectors';
    return 'Ready';
}
const selectedModel = defineModel<string>('model');
// OpenAI requests drop OpenRouter's variants and its delegation tools, so those
// controls stay visible but disabled, keeping their saved choice for OpenRouter models.
const openAiSelected = computed(() => isOpenAiModel(selectedModel.value));
const registeredTools = computed(() =>
    toolRegistry.listTools.value.filter(tool => !tool.chatOptInKey).map((tool) => ({
        definition: tool.definition,
        enabledValue: isChatToolSelected(tool, toolPreferences.preferences.value),
        name: tool.definition.function.name,
        openRouterOnly: openAiSelected.value && isOpenRouterOnlyTool(tool.definition.function.name),
    }))
);

const groupedToolCategories = computed(() => {
    const groups = new Map<
        string,
        Array<
            (typeof registeredTools.value)[number]
        >
    >();

    for (const tool of registeredTools.value) {
        const category = tool.definition.ui?.category || 'Other';
        const list = groups.get(category);
        if (list) list.push(tool);
        else groups.set(category, [tool]);
    }

    return Array.from(groups.entries()).map(([category, tools]) => ({
        category,
        tools,
    }));
});

const root = ref<HTMLElement | null>(null);
const toolsView = ref(false);
// Tool views keep the main view's height so the popover does not jump.
const lockedHeight = ref<number>();
const toolsButton = ref<HTMLButtonElement | null>(null);
const activeCategory = ref<string | null>(null);
const navigatingBack = ref(false);

const activeGroup = computed(() =>
    groupedToolCategories.value.find(
        (group) => group.category === activeCategory.value
    ) ?? null
);
const enabledGroupToolCount = computed(
    () => activeGroup.value?.tools.filter((tool) => tool.enabledValue).length ?? 0
);
const allGroupToolsEnabled = computed(
    () => !!activeGroup.value?.tools.length &&
        enabledGroupToolCount.value === activeGroup.value.tools.length
);

function setGroupToolsEnabled(enabled: boolean) {
    if (toolControlsDisabled.value) return;
    void toolPreferences.setTools(Object.fromEntries((activeGroup.value?.tools ?? []).map((tool) => [tool.name, enabled])));
}

const backButton = ref<HTMLButtonElement | null>(null);
// The category list is re-created on return, so focus finds its button by id.
let returnCategory: string | null = null;
const categoryIdPrefix = useId();
const categoryButtonId = (category: string) => `${categoryIdPrefix}-${encodeURIComponent(category).replace(/%/g, '_')}`;

watch(groupedToolCategories, (groups) => {
    if (
        activeCategory.value &&
        !groups.some((group) => group.category === activeCategory.value)
    ) {
        activeCategory.value = null;
    }
});

async function navigateToCategory(category: string | null, showTools = true) {
    if (remoteChat && showTools) return;
    if (!showTools) lockedHeight.value = undefined;
    else if (!toolsView.value) lockedHeight.value = root.value?.offsetHeight;
    navigatingBack.value = !category && (Boolean(activeGroup.value) || !showTools);
    toolsView.value = showTools;
    activeCategory.value = category;
    activeConnectorId.value = null;
    await nextTick();
}

async function openToolCategory(category: string) {
    returnCategory = category;
    await navigateToCategory(category);
    backButton.value?.focus();
}

async function openTools() {
    await navigateToCategory(null);
    backButton.value?.focus();
}

// Library pages (model and prompt pickers) open inside the panel like the tool views.
type LibraryPage = 'models' | 'prompts' | 'drafts';
/** Library lists get at least this much room in the desktop popover. */
const LIBRARY_MIN_HEIGHT = 480;
const libraryPage = ref<LibraryPage | null>(null);
const detailModelId = ref<string | null>(null);
let libraryTrigger: HTMLElement | null = null;
const subView = computed(() => toolsView.value || libraryPage.value !== null);

// The plugin switch explains itself on the list; a category page only notes that plugins are off.
const toolsSubtitle = computed(() => activeGroup.value && !toolPreferences.preferences.value.enabled
    ? 'Plugins are off. Your choices are kept.' : '');

const viewTitle = computed(() => {
    if (activeConnector.value) return activeConnector.value.name;
    if (activeGroup.value) return getCategoryLabel(activeGroup.value.category);
    if (toolsView.value) return 'Plugins & Connectors';
    if (libraryPage.value === 'models') return detailModelId.value ? 'Model details' : 'Models';
    if (libraryPage.value === 'prompts') return 'System prompts';
    if (libraryPage.value === 'drafts') return 'Saved drafts';
    return 'Chat settings';
});

const headerActions = computed(() => {
    if (libraryPage.value === 'models' && !detailModelId.value) {
        return [{ label: 'Open full catalog', icon: iconOpenFull.value, run: () => emit('open-model-catalog') }];
    }
    if (libraryPage.value === 'prompts') {
        return [
            { label: 'New prompt', icon: iconNewPrompt.value, run: () => emit('open-system-prompts', 'new') },
            { label: 'Open full library', icon: iconOpenFull.value, run: () => emit('open-system-prompts', 'home') },
        ];
    }
    return [];
});

const backLabel = computed(() => {
    if (activeGroup.value || activeConnector.value) return 'Back to Plugins & Connectors';
    if (detailModelId.value) return 'Back to models';
    return 'Back to chat settings';
});

// Expanded memory details scroll inside the popover rather than growing it.
const memoryHeight = ref<number>();
function holdMemoryHeight() {
    if (!props.sheet && !memoryHeight.value) memoryHeight.value = root.value?.offsetHeight;
}

// The popover keeps a fixed height while a sub-view is open so it does not
// jump; the sheet only keeps library pages from shrinking below the main view.
const rootStyle = computed(() => {
    if (props.sheet) {
        return libraryPage.value && lockedHeight.value ? { minHeight: `${lockedHeight.value}px` } : undefined;
    }
    const height = lockedHeight.value ?? memoryHeight.value;
    return height ? { height: `${height}px` } : undefined;
});

const openModelTouch = useTouchActivation(() => { void openLibraryPage('models'); });

// Switching conversations never leaves another thread's picker open. A new
// chat receiving its first id is the same conversation.
watch(() => props.threadId, (next, previous) => {
    if (!previous || next === previous) return;
    libraryPage.value = null;
    detailModelId.value = null;
    toolsView.value = false;
    activeCategory.value = null;
    activeConnectorId.value = null;
    lockedHeight.value = undefined;
    memoryHeight.value = undefined;
});

async function openLibraryPage(page: LibraryPage) {
    const active = document.activeElement;
    libraryTrigger = active instanceof HTMLElement ? active : null;
    const currentHeight = root.value?.offsetHeight ?? 0;
    lockedHeight.value = props.sheet
        ? currentHeight || undefined
        : Math.max(currentHeight, LIBRARY_MIN_HEIGHT);
    libraryPage.value = page;
    detailModelId.value = null;
    navigatingBack.value = false;
    await nextTick();
    backButton.value?.focus();
}

async function closeLibraryPage() {
    libraryPage.value = null;
    detailModelId.value = null;
    lockedHeight.value = undefined;
    navigatingBack.value = true;
    await nextTick();
    libraryTrigger?.focus();
}

async function openModelDetail(modelId: string) {
    detailModelId.value = modelId;
    await nextTick();
    backButton.value?.focus();
}

async function selectModelFromPage(modelId: string) {
    if (props.loading) return;
    selectedModel.value = modelId;
    void recordRecentModel(modelId).catch(() => undefined);
    await closeLibraryPage();
}

async function selectPromptFromPage(value: string) {
    await selectPrompt(value);
    if (!promptError.value) await closeLibraryPage();
}

async function backToSettings() {
    if (detailModelId.value) {
        // The models page returns focus to the row that opened the details.
        detailModelId.value = null;
        return;
    }
    if (libraryPage.value) {
        await closeLibraryPage();
        return;
    }
    if (activeConnector.value) {
        const id = activeConnector.value.id;
        activeConnectorId.value = null;
        navigatingBack.value = true;
        await nextTick();
        (document.getElementById(connectorButtonId(id)) ?? document.getElementById(`${categoryIdPrefix}-chat-connector-${id}`))?.focus();
        return;
    }
    const fromCategory = !!activeGroup.value;
    await navigateToCategory(null, fromCategory);
    if (fromCategory && returnCategory) document.getElementById(categoryButtonId(returnCategory))?.focus();
    else toolsButton.value?.focus();
}

/** Opens a connector's row (e.g. from the composer's key notice), keeping the keyboard down on phones. */
async function showConnector(id: string) {
    await nextTick();
    libraryPage.value = null;
    detailModelId.value = null;
    await navigateToCategory(null);
    const connector = pickerRows.value.find(item => item.id === id);
    if (connector && needsAttention(connector)) {
        if (isMobile.value) return openConnector(id);
        activeConnectorId.value = id;
        await nextTick();
        const panel = root.value?.querySelector<HTMLElement>('.chat-settings-connector-panel');
        (panel?.querySelector<HTMLElement>('input') ?? panel?.querySelector<HTMLElement>('button'))?.focus();
        return;
    }
    activeConnectorId.value = null;
    await nextTick();
    document.getElementById(`${categoryIdPrefix}-chat-connector-${id}`)?.focus();
}

watch(() => props.focusConnector, id => { if (id) void showConnector(id); }, { immediate: true });

// A passing reconnect removes the key form, so focus moves to the connector's switch;
// if the connector itself is gone, focus returns to the panel's back button.
async function focusConnectorSwitch(id: string | null) {
    await nextTick();
    const target = id ? document.getElementById(`${categoryIdPrefix}-chat-connector-${id}`) : null;
    (target ?? backButton.value)?.focus();
}

// A connector removed elsewhere (or no longer usable) closes its page instead of leaving a blank view.
watch(activeConnector, (now, before) => {
    if (now || !before || activeConnectorId.value !== before.id) return;
    activeConnectorId.value = null;
    void nextTick(() => backButton.value?.focus());
});

function getCategoryLabel(category: string) {
    if (category === 'Tasks' || category === 'OR3 Tasks') return 'Task lists';
    return category;
}

function getCategorySubtitle(category: string) {
    if (category === 'Tasks' || category === 'OR3 Tasks') {
        return 'Create, update, delete, and organize task lists/items';
    }
    return '';
}

// These will be provided by the parent component via v-model
// (the selected model is declared with the tool registry, which reads it).
const modelVariant = defineModel<string>('modelVariant');
const thinkingEnabled = defineModel<boolean>('thinkingEnabled');
const reasoningEffort = defineModel<string | undefined>('reasoningEffort');

// Dropdown menus read as raised panels: a light themed border instead of the
// default accent ring, matching the settings cards.
const selectMenuUi = {
    trailing: 'hidden',
    itemLabel: 'whitespace-normal',
    content:
        'ring-0! border-[length:var(--md-border-width)] border-[color:color-mix(in_srgb,var(--md-border-color)_45%,transparent)] data-[state=open]:animate-[fade-in_100ms_var(--ease-out)] data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)]',
} as const;

const iconReasoning = useIcon('chat.reasoning');
const iconVariantSettings = useIcon('chat.model.settings');
const iconToolWrench = useIcon('chat.tool.wrench');
const iconClose = useIcon('ui.close');
const iconChevronLeft = useIcon('ui.chevron.left');
const iconChevronRight = useIcon('ui.chevron.right');
const iconChevronDown = useIcon('ui.chevron.down');
const iconSystemPrompt = useIcon('chat.system_prompt');
const iconModelCatalog = useIcon('chat.model.catalog');
const iconOpenFull = useIcon('ui.fullscreen');
const iconOpenExternal = useIcon('ui.open-external');
const iconHistory = useIcon('editor.history');
const iconNewPrompt = useIcon('ui.plus');

// Theme overrides - Container
const containerPropsOverrides = useThemeOverrides({
        component: 'div',
        context: 'settings',
        identifier: 'settings.popover-container',
        isNuxtUI: false,
    });
const containerProps = computed(() => {
    return containerPropsOverrides.value;
});

const headerActionButtonProps = useButtonOverrides(
    { component: 'button', context: 'settings', identifier: SETTINGS_LIBRARY_THEME_IDS.headerAction },
    { variant: 'ghost', color: 'neutral', size: 'sm', square: true }
);

const closeButtonPropsOverrides = useThemeOverrides({
        component: 'button',
        context: 'settings',
        identifier: 'settings.close',
        isNuxtUI: true,
    });
const closeButtonProps = computed(() => {
    return {
        variant: 'ghost' as const,
        color: 'neutral' as const,
        size: 'sm' as const,
        square: true,
        ...closeButtonPropsOverrides.value,
    };
});

// The current-model row (narrow composers) opens the in-panel Models page.
const { resolveKnownModel, recordRecentModel } = useModelStore();
const modelLabelId = useId();
const promptLabelId = useId();
const { policy: workspacePolicy } = useWorkspaceModels();
const selectedModelLabel = computed(() => {
    if (!selectedModel.value) return 'Choose a model';
    const model = resolveKnownModel(selectedModel.value).model;
    const nickname = modelNickname(workspacePolicy.value.nicknames, model?.id ?? selectedModel.value);
    if (nickname) return nickname;
    return `${formatModelName(model?.name || selectedModel.value.split('/').at(-1) || selectedModel.value)} · ${modelIdentity({ id: selectedModel.value }).platformName}`;
});

function providerSlugFor(modelId: string): string {
    return getProviderSlug({ id: modelId });
}

const selectedProviderSlug = computed(() =>
    providerSlugFor(selectedModel.value ?? '')
);

const { defaultPromptId } = useDefaultPrompt();
const prompts = ref<PromptRecord[]>([]);
const promptSelection = ref(DEFAULT_PROMPT_SELECTION);
const promptLoading = ref(true);
const promptSaving = ref(false);
const promptError = ref('');
let promptLoadGeneration = 0;

const promptItems = computed(() => [
    {
        label: 'Default',
        value: DEFAULT_PROMPT_SELECTION,
        description: 'Use your default system prompt.',
    },
    {
        label: 'Disabled',
        value: DISABLED_PROMPT_SELECTION,
        description: 'Send no system prompt for this chat.',
    },
    ...prompts.value.map((prompt) => ({
        label: prompt.title,
        value: prompt.id,
        description: prompt.favorite ? 'Favorite system prompt' : 'Saved system prompt',
    })),
]);

const selectedPromptLabel = computed(() => {
    if (promptSelection.value === DISABLED_PROMPT_SELECTION) return 'Disabled';
    if (promptSelection.value === DEFAULT_PROMPT_SELECTION) {
        const name = prompts.value.find(
            (prompt) => prompt.id === defaultPromptId.value
        )?.title;
        return name ? `Default · ${name}` : 'Default';
    }
    return prompts.value.find((prompt) => prompt.id === promptSelection.value)
        ?.title ?? 'Unavailable prompt';
});

watch(
    () => [props.threadId, props.paneId, props.promptSelectionRevision],
    async () => {
        const generation = ++promptLoadGeneration;
        promptLoading.value = true;
        promptError.value = '';
        try {
            const [savedPrompts, selection] = await Promise.all([
                listPrompts(),
                props.threadId
                    ? getThreadSystemPrompt(props.threadId)
                    : Promise.resolve(
                          props.paneId
                              ? getPanePendingPrompt(props.paneId)
                              : null
                      ),
            ]);
            if (generation !== promptLoadGeneration) return;
            prompts.value = savedPrompts;
            promptSelection.value = selection || DEFAULT_PROMPT_SELECTION;
        } catch {
            if (generation === promptLoadGeneration)
                promptError.value = 'Could not load system prompts.';
        } finally {
            if (generation === promptLoadGeneration) promptLoading.value = false;
        }
    },
    { immediate: true }
);

async function selectPrompt(value: string) {
    if (promptSaving.value || value === promptSelection.value) return;
    if (!promptItems.value.some((item) => item.value === value)) return;
    promptSaving.value = true;
    promptError.value = '';
    try {
        if (props.threadId) {
            await updateThreadSystemPrompt(props.threadId, value);
        } else if (props.paneId) {
            setPanePendingPrompt(props.paneId, value);
            emit('pending-prompt-selected', value);
        } else {
            throw new Error('No chat is available for this selection.');
        }
        promptSelection.value = value;
        emit('prompt-selected', value);
    } catch {
        promptError.value = 'Could not change the system prompt.';
    } finally {
        promptSaving.value = false;
    }
}

// Model variant dropdown (options + descriptions from the shared helper).
const variantItems = useModelVariantItems(() => props.variantOptions ?? OPENROUTER_OPTION_DESCRIPTORS);

const activeVariantLabel = computed(
    () =>
        openAiSelected.value
            ? 'OpenRouter only'
            : variantItems.value.find(
                  (option) => option.value === modelVariant.value
              )?.label ?? (props.variantOptions === undefined ? 'Off' : '')
);

// Thinking level select: one dropdown for Disabled / Enabled / effort.
// The underlying data model (thinkingEnabled + reasoningEffort) is unchanged,
// so drafts, send payloads, and useAi keep working as before.
const defaultEffort = computed(
    () => props.reasoningDefaultEffort as OpenRouterReasoningEffort | undefined
);

const thinkingSelection = computed<string>({
    get: () =>
        resolveThinkingSelection({
            thinkingEnabled: thinkingEnabled.value ?? false,
            reasoningEffort: reasoningEffort.value,
            efforts: reasoningEffortOptions.value,
            defaultEffort: defaultEffort.value,
        }),
    set: (value) => {
        const next = applyThinkingSelection(
            value,
            reasoningEffortOptions.value
        );
        thinkingEnabled.value = next.thinkingEnabled;
        reasoningEffort.value = next.reasoningEffort;
    },
});

function capitalizeEffort(effort: string): string {
    return effort.charAt(0).toUpperCase() + effort.slice(1);
}

const thinkingItems = computed(() => [
    {
        label: 'Disabled',
        value: THINKING_DISABLED,
        // Not every model allows reasoning to be turned off; the send path
        // simply omits reasoning config rather than forcing it off.
        description: 'Answer without reasoning where supported.',
    },
    ...(reasoningEffortOptions.value.length > 0
        ? [...reasoningEffortOptions.value]
              .sort(
                  (a, b) =>
                      OPENROUTER_REASONING_EFFORTS.indexOf(
                          a as OpenRouterReasoningEffort
                      ) -
                      OPENROUTER_REASONING_EFFORTS.indexOf(
                          b as OpenRouterReasoningEffort
                      )
              )
              .map((effort) => ({
                  label: capitalizeEffort(effort),
                  value: effort,
                  description: getReasoningEffortDescription(effort),
              }))
        : [
              {
                  label: 'Enabled',
                  value: THINKING_BASIC,
                  description: 'Let the model reason before answering.',
              },
          ]),
]);

const thinkingValueLabel = computed(
    () =>
        thinkingItems.value.find(
            (item) => item.value === thinkingSelection.value
        )?.label ?? 'Disabled'
);

const reasoningEffortOptions = computed(() =>
    Array.isArray(props.reasoningEfforts) ? props.reasoningEfforts : []
);

// Tool switch (dynamic per tool)
const toolSwitches = new Map<string, ReturnType<typeof useThemeOverrides>>();
const getToolSwitchProps = (toolName: string) => {
    const overrides = toolSwitches.get(toolName) ?? useThemeOverrides({
        component: 'switch',
        context: 'settings',
        identifier: `settings.tool-${toolName}`,
        isNuxtUI: true,
    });
    toolSwitches.set(toolName, overrides);
    return {
        color: 'primary' as const,
        size: 'sm' as const,
        ...overrides.value,
    };
};

function settingsButton(identifier: string) {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'settings',
        identifier,
        isNuxtUI: true,
    });
    return computed(() => {
    const overrideValue: Record<string, unknown> = overrides.value || {};
    const baseClass = 'w-full';
    const mergedClass = [
        baseClass,
        typeof overrideValue.class === 'string' ? overrideValue.class : '',
    ]
        .filter(Boolean)
        .join(' ');
    return {
        variant: 'ghost' as const,
        size: 'sm' as const,
        block: true,
        ...overrideValue,
        class: mergedClass,
    };
});

}
const systemPromptsButtonProps = settingsButton('settings.system-prompts');
const modelCatalogButtonProps = settingsButton('settings.model-catalog');
</script>

<style scoped>
.chat-settings-popover {
    --chat-settings-divider-width: var(--md-border-width-subtle, var(--md-border-width));
    --chat-settings-row-padding: 0.4375rem 0.875rem;

    max-height: min(
        calc(100dvh - 2rem),
        calc(var(--reka-popover-content-available-height, 100dvh) - 0.5rem)
    );
    overflow: hidden;
    color: var(--md-on-surface);
    background: var(--md-surface);
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
}

.chat-settings-popover--sheet {
    /* Safari's floating toolbar can cover the sheet above the safe area. */
    --chat-settings-scroll-end: clamp(0.875rem, 100lvh - 100svh, 4rem);
    min-height: 0;
    max-height: none;
    border-radius: 0;
    flex: 1 1 auto;
}

.chat-settings-popover--sheet .chat-settings-body {
    overscroll-behavior-y: contain;
    scroll-padding-bottom: var(--chat-settings-scroll-end);
}

/*
 * Buttons center on the title line (themes may enlarge them on touch
 * screens); the tool views' subtitle wraps onto its own line below.
 */
.chat-settings-header {
    display: flex;
    flex-shrink: 0;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 1rem;
    padding: 0.75rem 1rem 0.5rem;
    border-bottom: var(--chat-settings-divider-width) solid
        color-mix(in srgb, var(--md-border-color) 40%, transparent);
}

.chat-settings-title {
    flex: 1;
    min-width: 0;
    font-size: 1rem;
    font-weight: 600;
    line-height: 1.5rem;
    letter-spacing: -0.012em;
}

.chat-settings-subtitle {
    flex-basis: 100%;
    margin-top: 0.125rem;
    /* Aligned with the title: back button (2rem - 0.25rem) + 1rem gap. */
    padding-inline-start: 2.75rem;
    color: var(--md-on-surface-variant);
    font-size: 0.75rem;
    line-height: 1.4;
}

.chat-settings-close {
    flex: none;
    margin-inline-end: -0.25rem;
}

/* Header actions sit tight against the close button. */
.chat-settings-header-action {
    flex: none;
    margin-inline-end: -0.75rem;
}

.chat-settings-back {
    display: inline-flex;
    width: 2rem;
    height: 2rem;
    flex: none;
    align-items: center;
    justify-content: center;
    margin-inline-start: -0.25rem;
    color: var(--md-on-surface);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}

.chat-settings-back:hover {
    background: var(--md-surface-hover);
}

.chat-settings-back:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
}

.chat-settings-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.75rem;
    min-height: 0;
    overflow-y: auto;
    padding: 0.625rem 0.625rem var(--chat-settings-scroll-end, 0.875rem);
}

.chat-settings-body > * {
    flex-shrink: 0;
}

.chat-settings-views {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
}

.chat-settings-prompt-view {
    display: flex;
    flex-direction: column;
    min-height: 0;
}

.chat-settings-view-enter-active,
.chat-settings-view-leave-active {
    transition:
        opacity var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, var(--ease-out)),
        transform var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, var(--ease-out));
}

.chat-settings-view-leave-active {
    position: absolute;
    inset: 0;
    pointer-events: none;
}

.chat-settings-view-enter-from,
.is-back > .chat-settings-view-leave-to {
    opacity: 0;
    transform: translateX(8px);
}

.chat-settings-view-leave-to,
.is-back > .chat-settings-view-enter-from {
    opacity: 0;
    transform: translateX(-8px);
}

.chat-settings-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-width: 0;
}

.chat-settings-heading {
    margin: 0;
    padding: 0 0.375rem;
    color: var(--md-on-surface-variant);
    font-size: 11px;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    line-height: 1rem;
}

.chat-settings-section-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-inline-end: 0.875rem;
}

/* A bordered card of rows separated by inset hairlines. */
.chat-settings-group {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}

/*
 * Row dividers are drawn with a pseudo-element instead of `border-top` so
 * they can be inset from both edges like grouped iOS lists.
 */
.chat-settings-group > * + * {
    position: relative;
}

.chat-settings-group > * + *::before {
    content: '';
    position: absolute;
    inset-inline: 0.875rem;
    top: 0;
    /* Keep the hairline above a row's hover fill. */
    z-index: 1;
    border-top: max(1px, var(--chat-settings-divider-width)) solid
        color-mix(in srgb, var(--md-border-color) 60%, transparent);
    pointer-events: none;
}

/*
 * Rows are USelectMenu triggers and UButtons, so their base button lives
 * inside a child component: layout is applied with :deep(). All rows share
 * one geometry so every section lines up exactly.
 */
:deep(.chat-settings-model-trigger),
:deep(.chat-settings-row-trigger),
.chat-settings-nav-button {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 0.875rem;
    width: 100%;
    height: auto;
    min-height: 2.75rem;
    padding: var(--chat-settings-row-padding);
    color: var(--md-on-surface);
    text-align: left;
    background: transparent;
    border: 0;
    border-radius: 0;
    cursor: pointer;
}

:deep(.chat-settings-row-trigger) {
    grid-template-columns: auto minmax(0, 1fr) auto auto;
}

.chat-settings-tools-entry {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    column-gap: 0.875rem;
}

.chat-settings-tools-entry :deep(.chat-settings-row-trigger) {
    grid-area: 1 / 1 / 2 / -1;
    grid-template-columns: subgrid;
}

.chat-settings-tools-entry .chat-settings-option-chevron {
    grid-column: 4;
}

/* The switch shares the row grid while staying outside the navigation button. */
.chat-settings-tools-master {
    grid-area: 1 / 3;
    align-self: center;
    z-index: 1;
}

:deep(.chat-settings-model-trigger:hover),
:deep(.chat-settings-row-trigger:hover),
.chat-settings-nav-button:hover {
    background: var(--md-surface-hover);
}

:deep(.chat-settings-model-trigger:focus-visible),
:deep(.chat-settings-row-trigger:focus-visible) {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: -2px;
}

/*
 * UButton wraps slotted content in its label span, which would lay the
 * icon/copy/chevron out with flex instead of the row grid. Collapsing the
 * wrapper keeps button rows on the same grid as the select rows.
 */
:is(.chat-settings-nav-button, .chat-settings-model-trigger) > [data-slot='label'] {
    display: contents;
}

.chat-settings-option-value {
    color: var(--md-on-surface-variant);
    font-size: 0.8125rem;
    line-height: 1.3;
    white-space: nowrap;
}

.chat-settings-option-chevron {
    color: var(--md-on-surface-variant);
    transition: transform var(--app-motion-duration-fast, 150ms)
        var(--app-motion-easing-standard, ease);
}

.chat-settings-option-chevron.is-open {
    transform: rotate(180deg);
}

.chat-settings-icon {
    display: inline-flex;
    width: 2rem;
    height: 2rem;
    flex: none;
    align-items: center;
    justify-content: center;
    color: var(--md-on-surface-variant);
    background: var(--md-surface-container-low);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}

.chat-settings-row-copy {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 0.125rem;
    text-align: left;
}

.chat-settings-row-title {
    display: block;
    color: var(--md-on-surface);
    font-size: 0.8125rem;
    font-weight: 500;
    line-height: 1.3;
}

.chat-settings-row-description {
    display: block;
    color: var(--md-on-surface-variant);
    font-size: 0.6875rem;
    font-weight: 400;
    line-height: 1.35;
}

.chat-settings-control {
    flex: none;
}

.chat-settings-switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.875rem;
    min-height: 2.75rem;
    padding: var(--chat-settings-row-padding);
}

/*
 * Off switches get a filled track and a hairline edge so they stay visible on
 * the white cards; the padding keeps the thumb where the 2px border put it.
 */
:deep(.chat-settings-control [data-slot='base'][data-state='unchecked']) {
    padding: 1px;
    background: var(--md-surface-container-high);
    border-width: 1px;
    border-color: var(--md-outline-variant);
}

.chat-settings-section-count {
    min-width: 1.25rem;
    color: var(--md-on-surface-variant);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    text-align: right;
}

.chat-settings-tool-category {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    gap: 0.875rem;
    min-height: 2.75rem;
    padding: var(--chat-settings-row-padding);
    color: var(--md-on-surface);
    text-align: left;
    transition: background-color var(--app-motion-duration-fast, 150ms)
        var(--app-motion-easing-standard, ease);
}

.chat-settings-tool-category:hover {
    background: var(--md-surface-hover);
}

.chat-settings-tool-category:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: calc(-1 * var(--app-focus-ring-width, 2px));
}

.chat-settings-bulk-row {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 0.875rem;
    min-height: 2.75rem;
    padding: var(--chat-settings-row-padding);
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}

.chat-settings-connector-panel {
    display: grid;
    gap: 0.75rem;
    padding: 0.875rem;
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}

.chat-settings-connector-note {
    margin: 0;
    color: var(--md-on-surface-variant);
    font-size: 0.8125rem;
    line-height: 1.4;
}

.chat-settings-tool-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.875rem;
    min-height: 2.75rem;
    padding: var(--chat-settings-row-padding);
}

@media (max-width: 640px) {
    .chat-settings-popover:not(.chat-settings-popover--sheet) {
        width: min(360px, calc(100vw - 1rem));
    }
}

@media (prefers-reduced-motion: reduce) {
    .chat-settings-tool-category {
        transition-duration: 1ms;
    }

    .chat-settings-option-chevron {
        transition: none;
    }
}
</style>
