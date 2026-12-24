<script setup lang="ts">
/**
 * Renders only from a structured request. Message text, markdown and
 * attachments are never parsed, so they can't create these controls.
 */
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { APPROVAL_CHAT_NOTE, decisionOptions } from '~~/shared/agents/copy';
import type { AgentAnswer, AgentAnswers, ApprovalRequest } from '~~/shared/agents/types';
import AgentQuestionForm from './AgentQuestionForm.vue';

const props = defineProps<{
    approval: ApprovalRequest;
    agentName?: string;
    /** A decision is on its way to the computer. */
    busy?: boolean;
    error?: string;
    /** A typed yes or no in the composer answers this request. */
    replyable?: boolean;
    /** Where a half-written answer is kept. */
    draft?: Record<string, AgentAnswer | undefined>;
}>();
const emit = defineEmits<{ decide: [optionId: string, answers?: AgentAnswers] }>();

const shieldIcon = useIcon('ui.shield');
const questionIcon = useIcon('sidebar.page.messages');
const computerIcon = useIcon('ui.lock');
const hintIcon = useIcon('ui.hint');
/** Tooltips only follow hover and keyboard focus, so a tap opens this one. */
const aboutOpen = ref(false);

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
/** A card that has just appeared may be under a finger meant for something else. */
const shownAt = Date.now();
function ignoreEarlyTap(event: MouseEvent) {
    if (!event.detail || Date.now() - shownAt > 500) return;
    event.preventDefault();
    event.stopPropagation();
}
const status = computed(() =>
    props.approval.status === 'pending' && secondsLeft.value === 0 ? 'expired' : props.approval.status);
const open = computed(() => status.value === 'pending');
const locked = computed(() => !open.value || props.busy || chosen.value !== null);
const countdown = computed(() => {
    const total = secondsLeft.value;
    return total >= 60 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : `${total}s`;
});
/** A clock on something that stays for hours only hurries people. */
const hurry = computed(() => secondsLeft.value < 60 * 60);
/** With one question, the agent's message only repeats it. */
const repeated = computed(() => {
    const questions = props.approval.form?.filter(field => !field.noteFor) ?? [];
    return questions.length === 1 && questions[0]!.label === props.approval.summary;
});
const ids = useId();
const decisions = computed(() => decisionOptions(props.approval));
const details = computed(() => {
    const { summary, action, target } = props.approval;
    return summary && summary !== action && summary !== target ? summary : '';
});
/** On a question, the deny option only declines to answer. */
const skip = computed(() => isQuestion.value ? props.approval.options.find(option => option.kind === 'deny') : undefined);
const answers = computed(() => props.approval.options.filter(option => option.kind === 'answer'));
const outcome = computed(() => {
    switch (status.value) {
        case 'allowed_once': return 'Allowed once';
        case 'denied': return isQuestion.value ? 'Skipped' : 'Denied';
        case 'answered': {
            const picked = !props.approval.form && answers.value.find(option => option.id === props.approval.selectedOptionId);
            return picked ? `You answered “${picked.label}”` : 'Answered';
        }
        case 'expired': return isQuestion.value ? 'This question expired.' : 'Expired. Nothing was allowed.';
        case 'cancelled': return isQuestion.value ? 'This question was withdrawn.' : 'Cancelled. Nothing was allowed.';
        default: return '';
    }
});

function choose(optionId: string, values?: AgentAnswers) {
    if (locked.value || props.approval.expiresAt <= Date.now()) {
        now.value = Date.now();
        return;
    }
    chosen.value = optionId;
    if (values) emit('decide', optionId, values);
    else emit('decide', optionId);
}
</script>

<template>
    <article class="approval" @click.capture="ignoreEarlyTap" :class="isQuestion ? 'approval--question' : 'approval--permission'"
        :data-status="status" :aria-label="isQuestion ? `Question from ${agent}` : `Permission request from ${agent}`">
        <header class="approval__header">
            <UIcon :name="isQuestion ? questionIcon : shieldIcon" class="approval__icon" aria-hidden="true" />
            <h3 class="approval__title">{{ isQuestion ? `${agent} has a question` : `${agent} needs your permission` }}</h3>
            <UTooltip v-if="isQuestion && approval.form" v-model:open="aboutOpen" text="Your answers go to the agent and its model provider. Don’t enter passwords or keys. Answering gives no permission."
                :delay-duration="150" disable-closing-trigger :content="{ side: 'top', collisionPadding: 12 }"
                :ui="{ content: 'h-auto max-w-64 px-3 py-2', text: 'whitespace-normal text-pretty leading-relaxed' }">
                <UButton type="button" color="neutral" variant="ghost" size="xs" square
                    aria-label="About your answers" @click.stop="aboutOpen = true">
                    <UIcon :name="hintIcon" class="size-3.5" />
                </UButton>
            </UTooltip>
            <span v-else-if="!isQuestion" class="approval__host">
                <UIcon :name="computerIcon" class="size-3" aria-hidden="true" />
                {{ approval.hostName }}
            </span>
        </header>

        <template v-if="isQuestion">
            <p v-if="!open || !repeated" class="approval__summary">{{ approval.summary }}</p>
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

        <AgentQuestionForm v-if="open && isQuestion && approval.form && answers[0]" :key="approval.approvalId"
            :fields="approval.form" :needs-answer="approval.detached" :draft="draft" :disabled="locked" :busy="chosen === answers[0].id"
            :submit-label="answers[0].label" @submit="choose(answers[0].id, $event)">
            <UButton v-if="skip" type="button" color="neutral" variant="ghost" size="sm" data-skip
                :disabled="locked" @click="choose(skip.id)">Skip</UButton>
        </AgentQuestionForm>

        <div v-else-if="open" class="approval__buttons" role="group" :aria-label="isQuestion ? 'Answers' : 'Your decision'">
            <template v-if="isQuestion">
                <button v-for="option in answers" :key="option.id" type="button" class="approval__pill"
                    :disabled="locked" :aria-busy="chosen === option.id" @click="choose(option.id)">
                    {{ option.label }}
                </button>
                <UButton v-if="skip" type="button" color="neutral" variant="ghost" size="sm" data-skip
                    :disabled="locked" @click="choose(skip.id)">Skip</UButton>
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

        <p v-if="open && (replyable || hurry)" class="approval__meta">
            <span v-if="replyable">{{ APPROVAL_CHAT_NOTE }}</span>
            <span v-if="hurry" class="approval__countdown">Expires in {{ countdown }}</span>
        </p>
        <p v-else-if="!open" class="approval__outcome" role="status">{{ outcome }}</p>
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
.approval__buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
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
.approval__meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.25rem 0.75rem; margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.approval__countdown { font-variant-numeric: tabular-nums; }
.approval__outcome { margin: 0; font-size: 0.8125rem; font-weight: 500; color: var(--md-on-surface-variant); }
.approval__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
/* Short panes keep the decision visible. Only the request details scroll. */
@container chat-pane (height < 550px) {
    .approval--permission {
        max-height: calc(var(--permission-space, 100cqh) - 1rem);
        gap: 0.25rem;
        padding: 0.5rem;
    }
    .approval--permission .approval__header { gap: 0.125rem 0.375rem; }
    .approval--permission .approval__facts {
        min-height: 2.5rem;
        overflow-y: auto;
        scrollbar-width: thin;
    }
    .approval--permission .approval__target { max-height: none; overflow: visible; }
    .approval--permission .approval__choice { flex-basis: 7rem; }
    .approval--permission .approval__buttons { align-items: flex-start; }
    .approval--permission .approval__choice:only-child {
        flex-direction: row;
        align-items: center;
        gap: 0.5rem;
    }
    .approval--permission .approval__choice:only-child .approval__button {
        flex: none;
        width: 40%;
    }
    .approval--permission .approval__choice:only-child .approval__hint {
        text-align: start;
        line-height: 1.2;
    }
}
</style>
