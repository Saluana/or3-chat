<template>
    <header class="space-y-2">
        <h2 class="font-heading text-lg text-[var(--md-on-surface)]">
            {{ step.title }}
        </h2>
        <p
            v-if="step.description"
            class="text-sm leading-relaxed whitespace-pre-line text-[var(--md-on-surface)]/60"
        >
            {{ step.description }}
        </p>
    </header>
</template>

<script setup lang="ts">
import type { WizardStep } from '~~/shared/cloud/wizard/types';

defineProps<{ step: WizardStep }>();
</script>
