<script setup lang="ts">
/**
 * Renders only from a structured request. Message text, markdown and
 * attachments are never parsed, so they can't create these controls.
 */
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { APPROVAL_CHAT_NOTE, decisionOptions } from '~~/shared/agents/copy';
import type { AgentAnswer, AgentAnswers, ApprovalRequest } from '~~/shared/agents/types';
import { approvalVisible } from './approval-visibility';
import AgentQuestionForm from './AgentQuestionForm.vue';

const props = defineProps<{
    approval: ApprovalRequest;
    agentName?: string;
    /** A decision is on its way to the computer. */
    busy?: boolean;
    error?: string;
    /** A typed yes or no in the composer answers this request. */
    replyable?: boolean;
    occludedBottom?: number;
    /** This device can't answer it. The sentence says where or how, and takes the controls' place. */
    elsewhere?: string;
    /** Where a half-written answer is kept. */
    draft?: Record<string, AgentAnswer | undefined>;
}>();
const emit = defineEmits<{ decide: [optionId: string, answers?: AgentAnswers] }>();

const card = ref<HTMLElement>();
const showHint = ref(false);
// Reserve the line so hiding the hint can't move the buttons or cause a resize loop.
// Sending still checks the actual bounds again in AgentChatPane.
watch([card, () => props.approval, () => props.replyable, () => props.occludedBottom], ([element, , replyable, inset], _, cleanup) => {
    showHint.value = false;
    if (!element || !replyable) return;
    const list = element.closest('.or3-scroll');
    if (!list) return;
    const update = () => { showHint.value = approvalVisible(element, list, inset ?? 0); };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : undefined;
    observer?.observe(element);
    observer?.observe(list);
    list.addEventListener('scroll', update, { passive: true });
    update();
    cleanup(() => {
        observer?.disconnect();
        list.removeEventListener('scroll', update);
    });
}, { flush: 'post' });

const shieldIcon = useIcon('ui.shield');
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
watch(
    () => [props.approval.approvalId, props.busy, props.error, props.approval.status, props.elsewhere] as const,
    ([id, busy, error, status, elsewhere], [oldId, oldBusy]) => {
        if (id !== oldId || (oldBusy && !busy) || (!busy && error) || status !== 'pending' || elsewhere) chosen.value = null;
    },
);

const isQuestion = computed(() => props.approval.kind === 'question');
const agent = computed(() => props.agentName || 'Your agent');
const secondsLeft = computed(() => Math.max(0, Math.ceil((props.approval.expiresAt - now.value) / 1000)));
/** A card that has just appeared may be under a finger meant for something else. */
let shownAt = Date.now();
watch(() => props.approval.approvalId, () => { shownAt = Date.now(); });
function ignoreEarlyTap(event: MouseEvent) {
    if (!event.detail || Date.now() - shownAt > 500) return;
    event.preventDefault();
    event.stopPropagation();
}
// Only the computer says when a request has expired. This device's clock may be wrong.
const status = computed(() => props.approval.status);
const open = computed(() => status.value === 'pending');
const locked = computed(() => !open.value || props.busy || chosen.value !== null);
const countdown = computed(() => {
    const total = secondsLeft.value;
    return total >= 60 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : `${total}s`;
});
/** A running clock only hurries people. It appears when time is really short. */
const hurry = computed(() => secondsLeft.value < 5 * 60);
/** With one question, the agent's message only repeats it. */
const repeated = computed(() => {
    const questions = props.approval.form?.filter(field => !field.noteFor) ?? [];
    return questions.length === 1 && questions[0]!.label === props.approval.summary;
});
const ids = useId();
const decisions = computed(() => decisionOptions(props.approval));
const hasDescriptions = computed(() => !isQuestion.value && decisions.value.some(choice => !!choice.description));
const denyOnly = computed(() => !isQuestion.value && !decisions.value.some(({ option }) => option.kind === 'allow_once'));
// Never give one scope more visual weight when the agent offers several.
const singleAllow = computed(() => decisions.value.filter(({ option }) => option.kind === 'allow_once').length === 1);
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

// Arrows move focus only. A choice always needs a separate activation.
function moveFocus(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const group = event.currentTarget as HTMLElement;
    const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || buttons.length < 2) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    buttons[(index + buttons.length + step) % buttons.length]?.focus();
}

function choose(optionId: string, values?: AgentAnswers) {
    if (locked.value) return;
    chosen.value = optionId;
    if (values) emit('decide', optionId, values);
    else emit('decide', optionId);
}
</script>

<template>
    <article ref="card" class="approval" tabindex="-1" @click.capture="ignoreEarlyTap" :class="isQuestion ? 'approval--question' : 'approval--permission'"
        :data-status="status" :aria-label="isQuestion ? `Question from ${agent}` : `Permission request from ${agent}`">
        <template v-if="isQuestion">
            <h3 class="sr-only">{{ agent }} has a question</h3>
            <p v-if="!open || !repeated" class="approval__title">{{ approval.summary }}</p>
        </template>
        <template v-else>
            <header class="approval__header">
                <UIcon :name="shieldIcon" class="approval__icon" aria-hidden="true" />
                <p role="heading" aria-level="3" class="approval__title">{{ denyOnly ? agent : agent + ' needs your permission' }}</p>
            </header>
            <dl class="approval__facts">
                <dt class="sr-only">Action</dt>
                <dd><span class="approval__action">{{ approval.action }}</span> <span class="approval__host">on {{ approval.hostName }}</span></dd>
                <template v-if="approval.target || details">
                    <dt class="sr-only">Request details</dt>
                    <dd>
                        <component :is="denyOnly ? 'details' : 'div'">
                            <summary v-if="denyOnly" class="cursor-pointer py-2">Request details</summary>
                            <pre v-if="approval.target" class="approval__target" tabindex="0">{{ approval.target }}</pre>
                            <p v-if="details" class="approval__target approval__summary" tabindex="0">{{ details }}</p>
                        </component>
                    </dd>
                </template>
            </dl>
        </template>

        <p v-if="error && open" role="alert" class="approval__error">{{ error }}</p>

        <p v-if="open && elsewhere" class="approval__elsewhere" role="status">{{ elsewhere }}</p>
        <AgentQuestionForm v-else-if="open && isQuestion && approval.form && answers[0]" :key="approval.approvalId"
            :fields="approval.form" :needs-answer="approval.detached" :draft="draft" :disabled="locked" :busy="chosen === answers[0].id"
            :submit-label="answers[0].label" @submit="choose(answers[0].id, $event)">
            <template #meta>
                <UTooltip v-model:open="aboutOpen" text="Your answers go to the agent and its model provider. Don’t enter passwords or keys. Answering gives no permission."
                    :delay-duration="150" disable-closing-trigger :content="{ side: 'top', collisionPadding: 12 }"
                    :ui="{ content: 'h-auto max-w-64 px-3 py-2', text: 'whitespace-normal text-pretty leading-relaxed' }">
                    <UButton type="button" color="neutral" variant="ghost" size="xs" square class="approval__about"
                        aria-label="About your answers" @click.stop="aboutOpen = true">
                        <UIcon :name="hintIcon" class="size-3.5" />
                    </UButton>
                </UTooltip>
                <span v-if="hurry" class="approval__meta">Expires in {{ countdown }}</span>
            </template>
            <UButton v-if="skip" type="button" color="neutral" variant="ghost" size="sm" data-skip
                :disabled="locked" @click="choose(skip.id)">Skip</UButton>
        </AgentQuestionForm>

        <div v-else-if="open" class="approval__footer">
            <p v-if="denyOnly" class="approval__elsewhere">
                {{ approval.target?.includes('content that OR3 cannot show')
                    ? 'Approval blocked because OR3 can’t show the full action.'
                    : 'This request doesn’t support one-time approval.' }}
            </p>
            <span v-if="(!denyOnly && replyable) || hurry" class="approval__meta">
                <span v-if="replyable && !denyOnly" :class="{ invisible: !showHint || locked }" :aria-hidden="!showHint || locked">{{ APPROVAL_CHAT_NOTE }}</span>
                <span v-if="hurry">Expires in {{ countdown }}</span>
            </span>
            <div class="approval__buttons" :class="{ 'approval__buttons--described': hasDescriptions }" role="group" @keydown="moveFocus" :aria-label="isQuestion ? 'Answers' : 'Your decision'">
                <template v-if="isQuestion">
                    <UButton v-for="option in answers" :key="option.id" type="button" color="neutral" variant="outline" size="sm"
                        class="approval__answer" :disabled="locked" :loading="chosen === option.id" @click="choose(option.id)">{{ option.label }}</UButton>
                    <UButton v-if="skip" type="button" color="neutral" variant="ghost" size="sm" data-skip
                        :disabled="locked" @click="choose(skip.id)">Skip</UButton>
                </template>
                <template v-else>
                    <!-- Fixed verbs: an agent can't relabel these into standing access. -->
                    <div v-for="(choice, index) in decisions" :key="choice.option.id" class="approval__choice">
                        <UButton :data-decision="choice.option.kind === 'allow_once' ? 'allow' : 'deny'"
                            :color="choice.option.kind === 'allow_once' ? 'primary' : 'neutral'"
                            :variant="choice.option.kind === 'deny' ? 'ghost' : singleAllow ? 'solid' : 'outline'" size="sm"
                            class="approval__button" :disabled="locked" :loading="chosen === choice.option.id"
                            :aria-describedby="choice.description ? `${ids}-${index}` : undefined"
                            @click="choose(choice.option.id)">{{ choice.verb }}</UButton>
                        <span v-if="choice.description" :id="`${ids}-${index}`" class="approval__scope">{{ choice.description }}</span>
                    </div>
                </template>
            </div>
        </div>

        <p v-if="!open" class="approval__outcome" role="status">{{ outcome }}</p>
    </article>
</template>

<style scoped>
.approval {
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
    gap: 0.75rem;
    padding: 1rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius-large);
    background: var(--md-surface);
    color: var(--md-on-surface);
    font-size: 0.875rem;
}
.approval:focus-visible { outline: 2px solid var(--md-focus-ring, var(--md-primary)); outline-offset: 2px; }
.approval__header { display: flex; align-items: center; gap: 0.5rem; }
.approval__icon { width: 1rem; height: 1rem; flex: none; color: var(--md-warning); }
.approval__title { margin: 0; font-size: 0.9375rem; font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
.approval__facts { display: grid; gap: 0.5rem; margin: 0; }
.approval__facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.approval__host, .approval__meta, .approval__scope { color: var(--md-on-surface-variant); }
.approval__target + .approval__target { margin-top: 0.5rem; }
.approval__target {
    max-height: clamp(4rem, 23dvh, 14rem);
    overflow-wrap: anywhere;
    margin: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 0.625rem 0.75rem;
    border-radius: var(--md-border-radius-small);
    background: color-mix(in srgb, var(--md-on-surface) 3%, var(--md-surface));
    font-size: 0.75rem;
    line-height: 1.5;
    white-space: pre-wrap;
}
.approval__summary { background: transparent; padding: 0; font: inherit; }
.approval__target:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); }
.approval__footer { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.approval__meta { display: inline-flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; font-size: 0.75rem; font-variant-numeric: tabular-nums; }
.approval__about { margin-inline-start: -0.25rem; color: var(--md-on-surface-variant); }
.approval__buttons { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.5rem; margin-inline-start: auto; }
.approval--question .approval__buttons { width: 100%; flex-direction: column; gap: 0.375rem; }
.approval__answer {
    width: 100%;
    min-height: 2.5rem;
    justify-content: flex-start;
    padding: 0.5rem 0.75rem;
    text-align: start;
    white-space: normal;
    overflow-wrap: anywhere;
}
.approval__buttons [data-skip] { align-self: flex-end; }
.approval__choice { display: flex; min-width: 0; max-width: 100%; align-items: center; gap: 0.375rem; }
/* Allow stays first for a screen reader and ends up on the outside edge. */
.approval__choice:has([data-decision='deny']) { order: -1; }
.approval__button { min-width: 5rem; justify-content: center; }
.approval__scope { font-size: 0.75rem; overflow-wrap: anywhere; }
.approval__outcome { margin: 0; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.approval__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
.approval__elsewhere { margin: 0; font-size: 0.8125rem; font-weight: 500; }
@container chat-pane (width < 420px) {
    .approval { padding: 0.75rem; }
    .approval--permission .approval__buttons { width: 100%; }
    .approval__choice { flex: 1 1 7rem; }
    .approval__button { width: 100%; }
}
@media (width < 640px), (pointer: coarse) {
    .approval--permission .approval__buttons { width: 100%; }
    .approval__choice { flex: 1 1 7rem; }
    .approval__button { width: 100%; min-height: 2.75rem; }
    .approval__buttons--described { flex-direction: column; align-items: stretch; margin-inline-start: 0; }
    .approval__buttons--described .approval__choice { flex: 0 0 auto; width: 100%; gap: 0.625rem; }
    .approval__buttons--described .approval__choice:has([data-decision='deny']) { order: 1; }
    .approval__buttons--described .approval__button { width: auto; flex: none; min-width: 6.5rem; }
    .approval__buttons--described .approval__scope { flex: 1 1 auto; }
}
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base {
        .approval__buttons button, .approval :deep(.question__actions button), .approval :deep(.question__choice) {
            min-height: calc(44px / var(--app-ui-zoom, 1)) !important;
        }
        .approval :deep(.question__actions button) { min-width: calc(44px / var(--app-ui-zoom, 1)); justify-content: center; }
    }
}
</style>
