<script setup lang="ts">
/** One cloud agent on its own: the rest of its setup, or what it may do. */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { replaceToolFilters } from '~/composables/agents/cloud/toolFilters';
import { createReusableTemplate } from '@vueuse/core';
import { useIcon } from '~/composables/useIcon';
import { isMobile } from '~/state/global';
import { backupOnly } from '~/composables/agents/cloud/museDelivery';
import { deliveryOffline } from '~/composables/agents/cloud/cloudAgents';
import AgentIdentity from '../AgentIdentity.vue';
import CloudTools from './CloudTools.vue';
import AppModal from '~/components/ui/AppModal.vue';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { openCloudChat, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import CloudAgentDetails from './CloudAgentDetails.vue';
import CloudAgentSetup from './CloudAgentSetup.vue';

const props = defineProps<{ agentId: string; reconnect?: boolean; initialTools?: boolean; inChat?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const cloud = useCloudAgents();
/** A new code is a new invitation. */
const id = ref(props.reconnect ? undefined : props.agentId);
const agent = computed(() => id.value ? cloud.agent(id.value) : undefined);
const provider = cloud.agent(props.agentId)?.provider;
/** Stays with the setup to its last page once it began there. */
const settingUp = ref(props.reconnect || !['active', 'revoked'].includes(agent.value?.status ?? 'revoked'));

const back = useIcon('ui.chevron.left');
const close = useIcon('ui.close');
const [DefineTitle, AgentTitle] = createReusableTemplate();
const [DefineBody, AgentBody] = createReusableTemplate();
const title = computed(() => agent.value?.name ?? (settingUp.value ? 'Connect again' : 'Agent'));
const sheetOpen = ref(true);
const toolsOpen = ref(!!props.initialTools);
watch(toolsOpen, open => { if (!open) replaceToolFilters(props.agentId); });
onBeforeUnmount(() => { if (toolsOpen.value) replaceToolFilters(props.agentId); });
const toolCount = ref<number>();
const backButton = ref<HTMLButtonElement>();
const details = ref<InstanceType<typeof CloudAgentDetails>>();
const status = computed(() => {
    const current = agent.value;
    if (!current || current.status === 'revoked') return 'Disconnected';
    if (backupOnly(current)) return 'Backup only';
    if (deliveryOffline(current)) return 'Offline';
    if (current.delivery.kind === 'hook' && !current.delivery.ready && !current.lastContactAt)
        return 'Setup required';
    return 'Connected';
});

watch(() => agent.value?.tools && agent.value.status === 'active', available => {
    if (!available) toolsOpen.value = false;
});
async function showTools(open: boolean) {
    toolsOpen.value = open;
    await nextTick();
    if (open) backButton.value?.focus({ preventScroll: true });
    else details.value?.focusTools();
}

/** A new connection gets a chat of its own. The old one stays to read. */
function reconnect() {
    id.value = undefined;
    settingUp.value = true;
}
function openChat(chat: string) {
    emit('close');
    void openCloudChat(chat, true);
}
</script>

<template>
    <DefineTitle>
        <template v-if="agent && !settingUp">
            <span v-if="toolsOpen" class="flex items-center gap-2">
                <button ref="backButton" type="button" :aria-label="'Back to ' + agent.name"
                    class="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset"
                    @click="showTools(false)">
                    <UIcon :name="back" class="size-5" />
                </button>
                <span class="min-w-0 text-base leading-5 wrap-anywhere">Tool access for {{ agent.name }}</span>
            </span>
            <AgentIdentity v-else :agent-key="agent.provider" :sleeping="agent.status !== 'active' || deliveryOffline(agent)"
                :preview="status">{{ agent.name }}</AgentIdentity>
        </template>
        <template v-else>{{ title }}</template>
    </DefineTitle>
    <DefineBody>
        <CloudAgentSetup v-if="settingUp && provider" v-model:agent-id="id" :provider="provider"
            @open-chat="openChat" @done="emit('close')" />
        <template v-else-if="agent">
            <CloudAgentDetails v-if="!toolsOpen" ref="details" :class="{ 'min-h-full': isMobile }"
                :agent-id="agent.id" :in-chat="inChat" :tool-count="toolCount"
                @tools="showTools(true)" @open-chat="openChat" @reconnect="reconnect" @done="emit('close')" />
            <CloudTools v-if="agent.tools && agent.status === 'active'" v-show="toolsOpen" :key="agent.id"
                :class="{ 'flex-1': isMobile }" :agent-id="agent.id" :open="toolsOpen" @count="toolCount = $event" />
        </template>
        <p v-else role="status">This agent isn’t here anymore.</p>
    </DefineBody>

    <ResponsiveSettingsSurface v-if="isMobile" v-model:open="sheetOpen" mobile fit-content
        :title="toolsOpen ? 'Tool access' : title" :description="toolsOpen ? title : 'Agent settings'"
        @after:leave="emit('close')">
        <template #content>
            <!-- Keep the handle still between views. The shared sheet caps the height on short screens. -->
            <div class="flex h-[32rem] min-h-0 flex-col">
                <header class="agent-sheet-header flex shrink-0 items-center gap-3 px-5 pb-1">
                    <div class="min-w-0 flex-1 text-base font-semibold"><AgentTitle /></div>
                    <button type="button" aria-label="Close agent settings"
                        class="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset"
                        @click="sheetOpen = false">
                        <UIcon :name="close" class="size-5" />
                    </button>
                </header>
                <div class="agent-sheet-body min-h-0 flex-1 px-5 py-4" :class="toolsOpen ? 'flex flex-col' : 'overflow-y-auto overscroll-contain scrollbar-hidden'">
                    <AgentBody />
                </div>
            </div>
        </template>
    </ResponsiveSettingsSurface>
    <AppModal v-else :open="true" :title="toolsOpen ? 'Tool access for ' + title : title" @update:open="open => !open && emit('close')">
        <template v-if="agent && !settingUp" #title><AgentTitle /></template>
        <AgentBody />
    </AppModal>
</template>

<style scoped>
/* Keep the same touch targets as AppModal when the phone theme scales down. */
.agent-sheet-header :deep(button) {
    width: calc(44px / var(--app-ui-zoom, 1));
    height: calc(44px / var(--app-ui-zoom, 1));
}
@layer utilities {
    .agent-sheet-body :deep(button:not([role='switch'], [role='radio'], .app-modal-row-target)) {
        min-height: calc(44px / var(--app-ui-zoom, 1)) !important;
    }
}
</style>
