<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { toolRegistryState } from '~/utils/chat/tool-registry-store';
import { reviewTitles, runAgentTool, toolLabel } from '~/composables/agents/cloud/agentTools';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import type { ToolReview } from '~~/shared/mcp/agent-tools';

const props = defineProps<{ agentId: string; name: string; review: ToolReview }>();
const cloud = useCloudAgents();
const more = useIcon('ui.chevron.down');
const showDetails = ref(false);
const titles = ref(new Map<string, string>());
const busy = ref(false);
const problem = ref(false);
const armed = ref(false);
const arm = setTimeout(() => { armed.value = true; }, 500);

const approval = computed(() => toolRegistryState.tools.get(props.review.name)?.definition.ui?.approval);
const preview = computed(() => {
    const args = props.review.arguments;
    const fields = new Set<string>();
    const question = approval.value?.question.replace(/\{(\w+)\}/g, (_, key: string) => {
        const value = titles.value.get(key) || args[key];
        if (typeof value !== 'string' && typeof value !== 'number') return '';
        fields.add(key);
        return String(value);
    });
    return {
        question: question || toolLabel(props.review.name),
        other: Object.entries(args).filter(([key]) => !fields.has(key)),
    };
});

function fieldName(key: string) {
    const label = key.replace(/[_-]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/\bid\b/gi, 'ID').replace(/^./, first => first.toUpperCase());
    return titles.value.has(key) ? label.replace(/ ID$/, '') : label;
}
async function decide(action: 'decline' | 'once' | 'always', event?: MouseEvent) {
    const { review, agentId } = props;
    if (review.state !== 'pending' || busy.value || (review.mode === 'ask' && (!armed.value || !event?.isTrusted))) return;
    busy.value = true;
    const { requestId, callId, version } = review;
    try {
        if (action === 'decline') await cloud.changeTool(agentId, { action: 'deny', requestId, callId, version });
        else await runAgentTool(cloud, agentId, review, action === 'always' && review.mode === 'ask');
    } catch { problem.value = true; }
    finally {
        await cloud.refresh(agentId);
        busy.value = false;
    }
}
function autoRun() {
    if (!document.hidden && props.review.mode === 'allow' && !problem.value) void decide('once');
}
onMounted(() => {
    void reviewTitles(props.review).then(result => { titles.value = result; }).catch(() => { /* Keep the original IDs. */ });
    document.addEventListener('visibilitychange', autoRun);
    autoRun();
});
onScopeDispose(() => {
    clearTimeout(arm);
    document.removeEventListener('visibilitychange', autoRun);
});
</script>

<template>
    <section class="dashboard-list pointer-events-auto mx-auto mb-3 max-h-[45dvh] max-w-[calc(100%-1rem)] gap-3 overflow-auto! p-4 text-sm md:max-w-full">
        <p v-if="problem || review.state === 'uncertain'" role="alert">Couldn’t confirm the result. Check before trying again.</p>
        <p v-else-if="review.mode === 'allow' || review.state === 'running'" role="status">{{ toolLabel(review.name) }}…</p>
        <template v-else>
            <div class="scrollbars min-h-14 overflow-auto wrap-anywhere">
                <div class="dashboard-list-description mb-1 flex items-baseline justify-between gap-2">
                    <p>{{ name }} needs your approval</p>
                    <button v-if="titles.size" type="button"
                        class="cursor-pointer underline decoration-current/40 underline-offset-4 hover:text-default hover:decoration-current focus-visible:text-default"
                        :aria-expanded="showDetails" @click="showDetails = !showDetails">{{ showDetails ? 'Hide details' : 'Details' }}</button>
                </div>
                <h3 class="text-[15px] leading-snug font-semibold whitespace-pre-wrap">{{ preview.question }}</h3>
                <dl v-if="preview.other.length" class="mt-2 grid grid-cols-[fit-content(30%)_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                    <div v-for="[key, arg] in preview.other" :key="key" class="contents">
                        <dt class="text-muted">{{ fieldName(key) }}</dt>
                        <dd class="min-w-0 whitespace-pre-wrap">{{ titles.get(key) || (typeof arg === 'string' ? arg : JSON.stringify(arg)) }}</dd>
                    </div>
                </dl>
                <dl v-if="showDetails" class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 text-sm text-muted">
                    <div v-for="key in titles.keys()" :key="key" class="contents">
                        <dt>{{ fieldName(key) }} ID</dt>
                        <dd>{{ review.arguments[key] }}</dd>
                    </div>
                </dl>
            </div>
            <div class="flex shrink-0 flex-wrap items-center justify-end gap-2 [&_button]:min-h-11">
                <UButton color="neutral" variant="ghost" :disabled="busy || !armed" @click="decide('decline', $event)">Decline</UButton>
                <UFieldGroup>
                    <UButton color="primary" :disabled="busy || !armed" @click="decide('once', $event)">Allow once</UButton>
                    <UPopover :content="{ side: 'top', align: 'end' }">
                        <UButton color="primary" square :icon="more" aria-label="More approval options"
                            class="min-w-11 justify-center" :disabled="busy || !armed" />
                        <template #content>
                            <UButton color="neutral" variant="ghost" class="min-h-11 w-full text-start whitespace-normal"
                                :disabled="busy || !armed" @click="decide('always', $event)">
                                {{ approval?.rememberLabel || 'Always allow this tool' }}
                            </UButton>
                        </template>
                    </UPopover>
                </UFieldGroup>
            </div>
        </template>
    </section>
</template>
