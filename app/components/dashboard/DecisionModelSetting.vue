<script setup lang="ts">
import { z } from 'zod';
import { computed, onMounted, onBeforeUnmount, watch, ref } from 'vue';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { resolveFastModel } from '~/utils/fast-model';
import { isOpenAiModel } from '~~/shared/openai/models';
import { DEFAULT_OPENROUTER_DECISION_MODEL, OpenRouterDecisionModelSchema } from '~~/shared/ai/decision-model';
import { DEFAULT_OPENROUTER_BASE_URL } from '~~/shared/config/constants';

type Choice = { label: string; value: string };

const { settings, set, ensureLoaded } = useAiSettings();
const selectProps = useThemeOverrides({ component: 'selectmenu', context: 'dashboard', identifier: 'dashboard.ai.decision-model', isNuxtUI: true });
const catalog = ref<Choice[]>([]);
const busy = ref(true);
const openAi = ref(false);
const error = ref('');
const defaultLabel = 'Typesafe: Jev (latest)';
const options = computed(() => {
    const choices = [...catalog.value];
    for (const value of [settings.value.decisionModel, DEFAULT_OPENROUTER_DECISION_MODEL]) {
        if (!choices.some(item => item.value === value))
            choices.unshift({ value, label: value === '~typesafe/jev-latest' ? defaultLabel : value });
    }
    return choices;
});
const fixedModel = computed(() => openAi.value ? 'GPT-6 Luna'
    : options.value.length === 1 ? options.value[0]?.label : undefined);
const isDefault = computed(() => settings.value.decisionModel === DEFAULT_OPENROUTER_DECISION_MODEL);

const resolved = ref(false);
let revision = 0;
async function load() {
    const operation = ++revision;
    const generation = getWorkspaceGeneration();
    const current = () => operation === revision && generation === getWorkspaceGeneration();
    busy.value = true;
    resolved.value = false;
    openAi.value = false;
    error.value = '';
    catalog.value = [];
    try {
        await ensureLoaded();
        if (!current()) return;
        const model = await resolveFastModel(getDb());
        if (!current()) return;
        openAi.value = isOpenAiModel(model);
        resolved.value = true;
        if (openAi.value) return;
        const response = await fetch(DEFAULT_OPENROUTER_BASE_URL + '/models?output_modalities=decisions', {
            credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error();
        const schema = z.object({ data: z.array(z.object({
            id: z.string(), name: z.string(), endpoints: z.array(z.string()).optional(),
        })) });
        const { data } = schema.parse(await response.json());
        if (current()) catalog.value = data.flatMap(model =>
            OpenRouterDecisionModelSchema.safeParse(model.id).success &&
            (!model.endpoints || model.endpoints.includes('/api/v1/decisions') || model.endpoints.includes('/api/alpha/decisions'))
                ? [{ label: model.name, value: model.id }] : []);
    } catch {
        if (current()) error.value = 'Couldn’t load the model list. Your current model still works.';
    } finally {
        if (current()) {
            resolved.value = true;
            busy.value = false;
        }
    }
}
onMounted(load);
const stop = subscribeActiveWorkspaceDb(load);
watch(() => {
    const session = getCachedSessionContext();
    return JSON.stringify([session?.user?.id, session?.workspace?.id, session?.role, session?.authorizationRevision]);
}, load, { flush: 'sync' });
onBeforeUnmount(() => { revision++; stop(); });

async function save(model: unknown) {
    const choice = OpenRouterDecisionModelSchema.safeParse(model);
    if (!choice.success || busy.value) return;
    const operation = revision;
    const generation = getWorkspaceGeneration();
    busy.value = true;
    error.value = '';
    try { await set({ decisionModel: choice.data }); }
    catch { if (operation === revision && generation === getWorkspaceGeneration()) error.value = 'Couldn’t save your model. Try again.'; }
    finally { if (operation === revision) busy.value = false; }
}
</script>

<template>
    <section class="dashboard-list-group" :class="{ invisible: !resolved }" :aria-busy="busy" :inert="!resolved">
        <span v-if="fixedModel" class="dashboard-list-heading">Model</span>
        <label v-else class="dashboard-list-heading" for="dashboard-decision-model">Model</label>
        <div v-if="fixedModel" class="decision-fixed">{{ fixedModel }}</div>
        <USelectMenu v-else id="dashboard-decision-model" v-bind="selectProps" :items="options" value-key="value"
            :model-value="settings.decisionModel" :disabled="busy" class="w-full"
            aria-describedby="decision-model-about" @update:model-value="save" />
        <p id="decision-model-about" class="dashboard-list-footnote">
            Makes quick choices for project memory, smart tool selection, and automatic system prompts.
            <template v-if="openAi">Set by your OpenAI fast model.</template>
            <UButton v-else-if="!isDefault" variant="link" color="neutral" class="decision-reset" :disabled="busy"
                label="Use the default" @click="save(DEFAULT_OPENROUTER_DECISION_MODEL)" />
        </p>
        <p v-if="error" class="dashboard-list-footnote text-error" role="alert">{{ error }}</p>
    </section>
</template>

<style scoped>
.decision-reset { padding: 0; margin-inline-start: 0.25rem; font-size: inherit; line-height: inherit; vertical-align: baseline; text-decoration: underline; text-underline-offset: 2px; }
.decision-fixed { padding: 0.5rem 0.75rem; border-radius: var(--md-border-radius); background: var(--md-surface-container); }
</style>
