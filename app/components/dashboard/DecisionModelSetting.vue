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

const { settings, set, ensureLoaded } = useAiSettings();
const selectProps = useThemeOverrides({ component: 'selectmenu', context: 'dashboard', identifier: 'dashboard.ai.decision-model', isNuxtUI: true });
const catalog = ref<{ label: string; value: string }[]>([]);
const busy = ref(true);
const openAi = ref(false);
const error = ref('');
const options = computed(() => {
    const choices = [...catalog.value];
    for (const value of [settings.value.decisionModel, DEFAULT_OPENROUTER_DECISION_MODEL]) {
        if (!choices.some(item => item.value === value))
            choices.unshift({ value, label: value === DEFAULT_OPENROUTER_DECISION_MODEL ? 'Perplexity Decider V1.2' : value });
    }
    return choices;
});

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
        if (generation === getWorkspaceGeneration()) error.value = 'Couldn’t load the model list.';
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
        <p v-if="openAi">GPT-6 Luna is used with your OpenAI fast model.</p>
        <USelectMenu v-else v-bind="selectProps" aria-label="Decision model" :items="options" value-key="value"
            :model-value="settings.decisionModel" :disabled="busy" class="w-full" @update:model-value="save" />
        <p v-if="error" class="dashboard-list-footnote text-error" role="alert">{{ error }}</p>
    </section>
</template>
