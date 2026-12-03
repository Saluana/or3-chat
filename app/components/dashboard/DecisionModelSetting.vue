<script setup lang="ts">
import { z } from 'zod';
import { computed, onMounted, ref } from 'vue';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { getDb, getWorkspaceGeneration } from '~/db/client';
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
const defaultLabel = 'Perplexity: Decider (latest)';
const options = computed(() => {
    const choices = [...catalog.value];
    for (const value of [settings.value.decisionModel, DEFAULT_OPENROUTER_DECISION_MODEL]) {
        if (!choices.some(item => item.value === value))
            choices.unshift({ value, label: value === '~perplexity/pplx-decider-latest' ? defaultLabel : value });
    }
    return choices;
});
const isDefault = computed(() => settings.value.decisionModel === DEFAULT_OPENROUTER_DECISION_MODEL);

onMounted(async () => {
    const generation = getWorkspaceGeneration();
    try {
        await ensureLoaded();
        openAi.value = isOpenAiModel(await resolveFastModel(getDb()));
        if (openAi.value) return;
        const response = await fetch(DEFAULT_OPENROUTER_BASE_URL + '/models?output_modalities=decisions&endpoints=%2Fapi%2Falpha%2Fdecisions', {
            credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error();
        const schema = z.object({ data: z.array(z.object({
            id: z.string(), name: z.string(), endpoints: z.array(z.string()).optional(),
        })) });
        const { data } = schema.parse(await response.json());
        if (generation === getWorkspaceGeneration()) catalog.value = data.flatMap(model =>
            OpenRouterDecisionModelSchema.safeParse(model.id).success &&
            (!model.endpoints || model.endpoints.includes('/api/alpha/decisions'))
                ? [{ label: model.name, value: model.id }] : []);
    } catch {
        if (generation === getWorkspaceGeneration()) error.value = 'Couldn’t load the model list. Your current model still works.';
    } finally { busy.value = false; }
});

async function save(model: unknown) {
    const choice = OpenRouterDecisionModelSchema.safeParse(model);
    if (!choice.success) return;
    const generation = getWorkspaceGeneration();
    busy.value = true;
    error.value = '';
    try { await set({ decisionModel: choice.data }); }
    catch { if (generation === getWorkspaceGeneration()) error.value = 'Couldn’t save your model. Try again.'; }
    finally { busy.value = false; }
}
</script>

<template>
    <section class="dashboard-list-group">
        <span v-if="openAi" class="dashboard-list-heading">Model</span>
        <label v-else class="dashboard-list-heading" for="dashboard-decision-model">Model</label>
        <div v-if="openAi" class="decision-fixed">GPT-6 Luna</div>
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
