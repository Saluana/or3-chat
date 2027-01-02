<template>
    <div class="space-y-6">
        <WizardStepHeading :step="step" />

        <div class="space-y-5">
            <WizardFieldRenderer
                v-for="field in baseFields"
                :key="String(field.key)"
                :field="field"
                :model-value="answers[field.key]"
                :error="fieldErrors[field.key]"
                @update:model-value="(value) => emit('update-field', field.key, value)"
                @generate-secret="(key) => emit('generate-secret', key)"
            />
        </div>

        <section
            v-for="group in providerGroups"
            :key="group.field"
            class="space-y-3"
        >
            <h3 class="font-heading text-sm">{{ group.title }}</h3>
            <p
                v-if="fieldErrors[group.field]"
                class="text-xs text-[var(--md-error)]"
            >
                {{ fieldErrors[group.field] }}
            </p>
            <div class="grid gap-4 md:grid-cols-2">
                <button
                    v-for="provider in group.providers"
                    :key="provider.id"
                    type="button"
                    class="provider-card text-left"
                    :class="providerCardClass(provider.id, answers[group.field])"
                    @click="emit('update-field', group.field, provider.id)"
                >
                    <div class="text-sm font-semibold">{{ provider.label }}</div>
                    <p class="mt-1 text-xs text-[var(--md-secondary)]">
                        Best for: {{ provider.idealUseCase }}
                    </p>
                    <div class="mt-3 text-xs">
                        <div class="font-semibold text-[var(--md-primary)]">Pros</div>
                        <ul class="mt-1 space-y-1 list-disc pl-4 text-[var(--md-on-surface)]">
                            <li
                                v-for="pro in provider.pros"
                                :key="pro"
                            >
                                {{ pro }}
                            </li>
                        </ul>
                    </div>
                    <div class="mt-3 text-xs">
                        <div class="font-semibold text-[var(--md-error)]">Cons</div>
                        <ul class="mt-1 space-y-1 list-disc pl-4 text-[var(--md-on-surface)]">
                            <li
                                v-for="con in provider.cons"
                                :key="con"
                            >
                                {{ con }}
                            </li>
                        </ul>
                    </div>
                </button>
            </div>
        </section>
    </div>
</template>

<script setup lang="ts">
import WizardStepHeading from './WizardStepHeading.vue';
import { computed } from 'vue';
import { listImplementedProviders } from '~~/shared/cloud/wizard/catalog';
import type { WizardAnswers, WizardStep } from '~~/shared/cloud/wizard/types';
import { getVisibleWizardFields } from '~~/shared/cloud/wizard/fields';
import WizardFieldRenderer from './WizardFieldRenderer.vue';

const props = defineProps<{
    step: WizardStep;
    answers: WizardAnswers;
    fieldErrors: Partial<Record<keyof WizardAnswers, string>>;
}>();

const emit = defineEmits<{
    (event: 'update-field', key: keyof WizardAnswers, value: unknown): void;
    (event: 'generate-secret', key: keyof WizardAnswers): void;
}>();

const groups = [
    { field: 'authProvider', title: 'Auth Provider', kind: 'auth' },
    { field: 'syncProvider', title: 'Workspace Database', kind: 'sync' },
    { field: 'storageProvider', title: 'Storage Provider', kind: 'storage' },
] as const;

const baseFields = computed(() => getVisibleWizardFields(props.step, props.answers)
    .filter((field) => !groups.some((group) => group.field === field.key)));

const providerGroups = computed(() => props.answers.ssrAuthEnabled
    ? groups
        // Accounts still use the workspace store when transfer is disabled.
        .filter(group => group.kind !== 'storage' || props.answers.storageEnabled)
        .map(group => ({
            ...group,
            providers: listImplementedProviders(group.kind, props.answers.deploymentTarget),
        }))
    : []);

function providerCardClass(selectedId: string, currentId: string): string {
    if (selectedId === currentId) {
        return 'border-[length:var(--md-border-width-strong)] border-[var(--md-primary)] bg-[var(--md-primary)]/8';
    }
    return 'border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-surface)] hover:bg-[var(--md-inverse-surface)]/6';
}
</script>

<style scoped>
.provider-card {
    border-width: var(--md-border-width);
    border-radius: var(--md-border-radius);
    padding: 12px;
    transition: background-color 0.15s ease, border-color 0.15s ease;
}
</style>
