<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { useDelegationResults } from '~/composables/chat/useDelegationResults';
import {
    resolveToolCard,
    toolCardBindingKey,
    type ToolCardBinding
} from '~/composables/chat/tool-cards';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import type { ToolCardMessage } from '~/utils/chat/tool-card-context';
import ToolCallIndicator from '../ToolCallIndicator.vue';
import { toolCallForDisplay } from '~/utils/chat/tool-routing';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import ToolCardSlot from './ToolCardSlot.vue';
import DelegationActivity from '../DelegationActivity.vue';
import { DELEGATE_CHAT_TOOL } from '~~/shared/chat/delegation';
const props = defineProps<{
    toolCalls: ToolCallInfo[];
    message: ToolCardMessage;
}>();
const emit = defineEmits<{ resize: [] }>();
const displayCalls = computed(() => props.toolCalls.flatMap(call => toolCallForDisplay(call) ?? []));
// On refresh local package names aren't registered until tools boot. Only
// request them for an actual saved call that lacks a renderer.
onMounted(() => {
    if (displayCalls.value.some(call => call.result?.startsWith('or3-tool-result:') && !resolveToolCard(call.name)))
        void ensureDeferredBootGroup('tools');
});
const results = useDelegationResults(() => props.message, () => displayCalls.value);
const blocks = computed(() => {
    const out: { calls: ToolCallInfo[]; binding?: ToolCardBinding; delegation?: boolean }[] = [];
    for (const display of displayCalls.value) {
        const saved = display.id && display.result && results.value.get(display.id + ':' + display.result);
        const call = saved ? { ...display, result: saved } : display;
        if (call.name === DELEGATE_CHAT_TOOL) { out.push({ calls: [call], delegation: true }); continue; }
        const binding = resolveToolCard(call.name);
        const ready =
            binding && (binding.renderWhile === 'always' || call.status === 'complete' ||
                (isConnectorToolName(call.name) && typeof call.result === 'string'));
        if (ready && binding.placement === 'end') continue;
        if (ready) out.push({ calls: [call], binding });
        else {
            const previous = out.at(-1);
            if (previous && !previous.binding && !previous.delegation &&
                (previous.calls[0]?.name === 'search_models') === (call.name === 'search_models')) previous.calls.push(call);
            else out.push({ calls: [call] });
        }
    }
    return out;
});
</script>
<template>
    <template v-for="(block, index) in blocks" :key="block.calls[0]?.id ?? index"
        ><DelegationActivity v-if="block.delegation" :call="block.calls[0]!" :message-id="message.id" @resize="emit('resize')" />
        <ToolCardSlot
            v-else-if="block.binding"
            :key="toolCardBindingKey(block.binding)"
            :binding="block.binding"
            :call="block.calls[0]!"
            :message="message"
            @resize="emit('resize')" /><ToolCallIndicator
            v-else
            :tool-calls="block.calls"
            @resize="emit('resize')"
    /></template>
</template>
