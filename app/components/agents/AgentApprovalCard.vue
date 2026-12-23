<script setup lang="ts">
/**
 * Renders only from a structured request. Message text, markdown and
 * attachments are never parsed, so they can't create these controls.
 */
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { APPROVAL_CHAT_NOTE, decisionOptions } from '~~/shared/agents/copy';
import type { ApprovalRequest } from '~~/shared/agents/types';

const props = defineProps<{
    approval: ApprovalRequest;
    agentName?: string;
    /** A decision is on its way to the computer. */
    busy?: boolean;
    error?: string;
}>();
const emit = defineEmits<{ decide: [optionId: string] }>();

const shieldIcon = useIcon('ui.shield');
const questionIcon = useIcon('sidebar.page.messages');
const computerIcon = useIcon('ui.lock');

const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;
watch(() => props.approval.status, (status) => {
    clearInterval(timer);
    if (status === 'pending') timer = setInterval(() => { now.value = Date.now(); }, 1000);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(timer));

/** Set on the first tap, before any request goes out. */
const chosen = ref<string | null>(null);
watch(() => [props.approval.approvalId, props.busy, props.error] as const, ([id, busy, error], [oldId]) => {
    if (id !== oldId || (!busy && error)) chosen.value = null;
});

const isQuestion = computed(() => props.approval.kind === 'question');
const agent = computed(() => props.agentName || 'Your agent');
const secondsLeft = computed(() => Math.max(0, Math.ceil((props.approval.expiresAt - now.value) / 1000)));
const status = computed(() =>
    props.approval.status === 'pending' && secondsLeft.value === 0 ? 'expired' : props.approval.status);
const open = computed(() => status.value === 'pending');
const locked = computed(() => !open.value || props.busy || chosen.value !== null);
const countdown = computed(() => {
    const total = secondsLeft.value;
    return total >= 60 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : `${total}s`;
});
const ids = useId();
const decisions = computed(() => decisionOptions(props.approval));
const details = computed(() => {
    const { summary, action, target } = props.approval;
    return summary && summary !== action && summary !== target ? summary : '';
});
const answers = computed(() => props.approval.options.filter(option => option.kind === 'answer'));
const outcome = computed(() => {
    switch (status.value) {
        case 'allowed_once': return 'Allowed once';
        case 'denied': return 'Denied';
        case 'answered': {
            const picked = answers.value.find(option => option.id === props.approval.selectedOptionId);
            return picked ? `You answered “${picked.label}”` : 'Answered';
        }
        case 'expired': return isQuestion.value ? 'This question expired.' : 'Expired. Nothing was allowed.';
        case 'cancelled': return isQuestion.value ? 'This question was withdrawn.' : 'Cancelled. Nothing was allowed.';
        default: return '';
    }
});

function choose(optionId: string) {
    if (locked.value || props.approval.expiresAt <= Date.now()) {
        now.value = Date.now();
        return;
    }
    chosen.value = optionId;
    emit('decide', optionId);
}
</script>

<template>
    <article class="approval" :class="isQuestion ? 'approval--question' : 'approval--permission'"
        :data-status="status" :aria-label="isQuestion ? `Question from ${agent}` : `Permission request from ${agent}`">
        <header class="approval__header">
            <UIcon :name="isQuestion ? questionIcon : shieldIcon" class="approval__icon" aria-hidden="true" />
            <h3 class="approval__title">{{ isQuestion ? `${agent} has a question` : `${agent} needs your permission` }}</h3>
            <span class="approval__host">
                <UIcon :name="computerIcon" class="size-3" aria-hidden="true" />
                {{ approval.hostName }}
            </span>
        </header>

        <template v-if="isQuestion">
            <p class="approval__summary">{{ approval.summary }}</p>
        </template>
        <dl v-else class="approval__facts">
            <dt>Action</dt>
            <dd class="approval__action">{{ approval.action }}</dd>
            <template v-if="approval.target">
                <dt>Target</dt>
                <dd><pre class="approval__target" tabindex="0">{{ approval.target }}</pre></dd>
            </template>
            <template v-if="details">
                <dt>Details</dt>
                <dd><pre class="approval__target" tabindex="0">{{ details }}</pre></dd>
            </template>
        </dl>

        <p v-if="error && open" role="alert" class="approval__error">{{ error }}</p>

        <div v-if="open" class="approval__buttons" role="group" :aria-label="isQuestion ? 'Answers' : 'Your decision'">
            <template v-if="isQuestion">
                <button v-for="option in answers" :key="option.id" type="button" class="approval__pill"
                    :disabled="locked" :aria-busy="chosen === option.id" @click="choose(option.id)">
                    {{ option.label }}
                </button>
            </template>
            <template v-else>
                <!-- Fixed verbs: an agent can't relabel these into standing access. -->
                <div v-for="(choice, index) in decisions" :key="choice.option.id" class="approval__choice">
                    <UButton :data-decision="choice.option.kind === 'allow_once' ? 'allow' : 'deny'"
                        :color="choice.option.kind === 'allow_once' ? 'warning' : 'neutral'"
                        :variant="choice.option.kind === 'allow_once' ? 'solid' : 'outline'" size="md"
                        class="approval__button" :disabled="locked" :loading="chosen === choice.option.id"
                        :aria-describedby="choice.description ? `${ids}-${index}` : undefined"
                        @click="choose(choice.option.id)">{{ choice.verb }}</UButton>
                    <span v-if="choice.description" :id="`${ids}-${index}`" class="approval__hint">{{ choice.description }}</span>
                </div>
            </template>
        </div>

        <p v-if="open" class="approval__meta">
            <span v-if="!isQuestion">{{ APPROVAL_CHAT_NOTE }}</span>
            <span v-else>A question, not a permission request.</span>
            <span class="approval__countdown">Expires in {{ countdown }}</span>
        </p>
        <p v-else class="approval__outcome" role="status">{{ outcome }}</p>
    </article>
</template>

<style scoped>
.approval {
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
    padding: 0.875rem;
    border-radius: var(--md-border-radius-large, 0.75rem);
    color: var(--md-on-surface);
}
.approval--permission {
    border: 2px solid color-mix(in srgb, var(--md-warning, #b45309) 65%, transparent);
    background: color-mix(in srgb, var(--md-warning, #b45309) 7%, var(--md-surface));
}
.approval--question {
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    background: var(--md-surface-container-low, var(--md-surface));
}
.approval:not([data-status='pending']) { border-width: var(--md-border-width, 1px); border-color: var(--md-outline-variant); background: var(--md-surface); }
.approval__header { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.approval__icon { width: 1.125rem; height: 1.125rem; flex: none; }
.approval--permission .approval__icon { color: var(--md-warning, #b45309); }
.approval__title { flex: 1; min-width: 10rem; margin: 0; font-size: 0.875rem; font-weight: 600; }
.approval__host {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    border-radius: 999px;
    padding: 0.125rem 0.5rem;
    font-size: 0.75rem;
    color: var(--md-on-surface-variant);
}
.approval__facts { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 0.75rem; margin: 0; font-size: 0.8125rem; }
.approval__facts dt { color: var(--md-on-surface-variant); }
.approval__facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.approval__target { max-height: 10rem; margin: 0; overflow: auto; padding: 0.375rem 0.5rem; border: var(--md-border-width, 1px) solid var(--md-outline-variant); border-radius: var(--md-border-radius-small, 0.375rem); background: var(--md-surface); font-size: 0.75rem; white-space: pre-wrap; }
.approval__action { font-weight: 500; }
.approval__summary { margin: 0; font-size: 0.875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.approval__buttons { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.approval__choice { display: flex; flex: 1 1 9rem; flex-direction: column; gap: 0.25rem; min-width: 0; }
.approval__button { width: 100%; min-height: 2.75rem; justify-content: center; }
.approval__hint { text-align: center; font-size: 0.75rem; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.approval__pill {
    min-height: 2.5rem;
    padding: 0.375rem 0.875rem;
    border: var(--md-border-width, 1px) solid var(--md-outline);
    border-radius: 999px;
    background: var(--md-surface);
    font-size: 0.8125rem;
    text-align: start;
    overflow-wrap: anywhere;
}
.approval__pill:hover:not(:disabled) { background: var(--md-surface-hover); }
.approval__pill:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); }
.approval__pill:disabled { opacity: 0.6; }
.approval__meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.25rem 0.75rem; margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.approval__countdown { font-variant-numeric: tabular-nums; }
.approval__outcome { margin: 0; font-size: 0.8125rem; font-weight: 500; color: var(--md-on-surface-variant); }
.approval__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
</style>
