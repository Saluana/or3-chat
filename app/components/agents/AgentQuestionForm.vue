<script setup lang="ts">
/** Typed fields an agent asked for. Labels are its own words, shown as text. */
import { computed, nextTick, reactive, ref, useId } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { formProblem, readAnswers } from '../../../packages/agent-connector/src/contracts';
import type { AgentAnswer, AgentAnswers, AgentQuestionField } from '~~/shared/agents/types';

const props = defineProps<{
    fields: AgentQuestionField[];
    submitLabel: string;
    /** Sending nothing would mean nothing to the agent. */
    needsAnswer?: boolean;
    disabled?: boolean;
    busy?: boolean;
    /** Holds what is typed, for a card that may be taken off the page and put back. */
    draft?: Record<string, AgentAnswer | undefined>;
}>();
const emit = defineEmits<{ submit: [answers: AgentAnswers] }>();

const ids = useId();
const sendIcon = useIcon('glyph.arrow-right');
const root = ref<HTMLFormElement>();
type Value = AgentAnswer | undefined;
const values = props.draft ?? reactive<Record<string, Value>>({});
for (const { id, type, default: initial } of props.fields)
    if (!(id in values)) values[id] = Array.isArray(initial) ? [...initial] : initial ?? (type === 'multiselect' ? [] : undefined);
/** Set on a failed submit, then kept current while the owner corrects it. */
const checked = ref(false);
const isNumber = (field: AgentQuestionField) => field.type === 'number' || field.type === 'integer';
/** Numbers stay as typed until they are read, so a half-written one isn't rewritten. */
function answer(field: AgentQuestionField): Value {
    const value = values[field.id];
    return isNumber(field) && typeof value === 'string' && value.trim() ? Number(value) : value;
}
const input = () => Object.fromEntries(props.fields.map((field) => [field.id, answer(field)]));
function problem(field: AgentQuestionField) {
    if (!checked.value) return;
    const answers = input();
    const written = note(field);
    return formProblem(props.fields, answers, field) || (written && formProblem(props.fields, answers, written));
}
const mustAnswer = computed(() => props.needsAnswer || questions.value.length === 1);
const empty = computed(() => checked.value && mustAnswer.value && !Object.keys(readAnswers(props.fields, input()) ?? { invalid: true }).length);

/** Words of the owner's own belong with the choices they add to. */
const questions = computed(() => props.fields.filter((field) => !field.noteFor));
const note = (field: AgentQuestionField) => props.fields.find((other) => other.noteFor === field.id);
/** One choice is one tap. */
const oneTap = computed(() => {
    const [field, ...others] = questions.value;
    return !!field && !others.length && field.default === undefined && field.type !== 'multiselect' && hasChoices(field);
});

const inputTypes = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };
const hasChoices = (field: AgentQuestionField) => field.type === 'boolean' || !!field.options;
const hasNote = (field: AgentQuestionField) => {
    const written = note(field);
    return written && !!String(values[written.id] ?? '').trim();
};
const long = (field: AgentQuestionField) => field.type === 'text' && !field.format && (field.max ?? 1000) > 200;
const immediate = computed(() => oneTap.value && !hasNote(questions.value[0]!));
const describedBy = (field: AgentQuestionField, index: number) => [
    immediate.value && `${ids}-immediate`, field.description && `${ids}-${index}-hint`, problem(field) && `${ids}-${index}-error`,
].filter(Boolean).join(' ') || undefined;
const choices = (field: AgentQuestionField) => field.type === 'boolean'
    ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }]
    : field.options ?? [];

/** The picker works in local time. The agent gets the exact moment. */
function shown(field: AgentQuestionField) {
    const value = values[field.id] ?? '';
    if (field.format !== 'date-time' || !value) return value;
    const time = new Date(String(value));
    return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
function type(field: AgentQuestionField, event: Event) {
    const text = (event.target as HTMLInputElement).value;
    values[field.id] = field.format === 'date-time' && text ? new Date(text).toISOString() : text;
}
const isPicked = (field: AgentQuestionField, value: string | boolean) => field.type === 'multiselect'
    ? (values[field.id] as string[]).includes(value as string) : values[field.id] === value;
function pick(field: AgentQuestionField, value: string | boolean) {
    if (immediate.value) {
        values[field.id] = value;
        return submit();
    }
    if (field.type !== 'multiselect') values[field.id] = (!field.required || hasNote(field)) && values[field.id] === value ? undefined : value;
    else values[field.id] = isPicked(field, value)
        ? (values[field.id] as string[]).filter((entry) => entry !== value)
        : [...(values[field.id] as string[]), value as string];
}

async function submit() {
    if (props.disabled) return;
    const answers = readAnswers(props.fields, input());
    if (answers && (!mustAnswer.value || Object.keys(answers).length)) return emit('submit', answers);
    checked.value = true;
    await nextTick();
    root.value?.querySelector<HTMLElement>(answers ? 'input, textarea, button' : '[aria-invalid="true"], [data-invalid] button')?.focus();
}
</script>

<template>
    <form ref="root" class="question" :class="{ 'question--single': questions.length === 1 }" novalidate @submit.prevent="submit">
        <component :is="hasChoices(field) ? 'fieldset' : 'div'" v-for="(field, index) in questions" :key="field.id"
            class="question__field" :data-invalid="problem(field) ? '' : undefined"
            :aria-describedby="hasChoices(field) ? describedBy(field, index) : undefined">
            <component :is="hasChoices(field) ? 'legend' : 'label'" class="question__label"
                :for="hasChoices(field) ? undefined : `${ids}-${index}`">
                {{ field.label }}<span v-if="!field.required && questions.some((other) => other.required)" class="question__optional"> (optional)</span>
            </component>
            <p v-if="field.description" :id="`${ids}-${index}-hint`" class="question__hint">{{ field.description }}</p>

            <p v-if="immediate" :id="`${ids}-immediate`" class="question__hint">Choosing an option sends your answer immediately.</p>
            <div v-if="hasChoices(field)" class="question__choices">
                <button v-for="choice in choices(field)" :key="String(choice.value)" type="button" class="question__choice" :data-many="field.type === 'multiselect' || undefined"
                    :aria-pressed="immediate ? undefined : isPicked(field, choice.value)" :disabled="disabled"
                    @click="pick(field, choice.value)"><span>{{ choice.label }}</span><span v-if="'description' in choice && choice.description"
                        class="question__hint">{{ choice.description }}</span></button>
            </div>
            <component :is="long(field) ? 'textarea' : 'input'" v-else :id="`${ids}-${index}`" class="question__input"
                :type="long(field) ? undefined : field.format ? inputTypes[field.format] : 'text'"
                :inputmode="isNumber(field) ? 'decimal' : undefined" :rows="long(field) ? 2 : undefined"
                autocomplete="off" :value="shown(field)" :disabled="disabled" :aria-required="field.required || undefined"
                :aria-invalid="problem(field) ? 'true' : undefined" :aria-describedby="describedBy(field, index)"
                @input="type(field, $event)" @keydown.enter="($event.metaKey || $event.ctrlKey) && submit()" />

            <div v-if="note(field)" class="question__custom">
                <input class="question__input" type="text" maxlength="8000" autocomplete="off" :enterkeyhint="oneTap ? 'send' : undefined"
                    placeholder="Or write your own answer" :aria-label="`Your own answer to: ${field.label}`"
                    :value="values[note(field)!.id]" :disabled="disabled" @input="type(note(field)!, $event)" />
                <UButton v-if="oneTap" type="submit" square size="sm" color="neutral" variant="ghost" data-answer
                    :icon="sendIcon" aria-label="Send answer" :loading="busy"
                    :disabled="disabled || (!hasNote(field) && values[field.id] === undefined)" />
            </div>
            <p v-if="problem(field)" :id="`${ids}-${index}-error`" class="question__error" role="alert">{{ problem(field) }}</p>
        </component>
        <p v-if="empty" class="question__error" role="alert">{{ questions.length > 1 ? 'Answer at least one question, or skip.' : 'Choose or write an answer.' }}</p>
        <div class="question__actions">
            <slot name="meta" />
            <span class="question__gap" />
            <slot />
            <UButton v-if="!oneTap" type="submit" color="primary" size="sm" data-answer :disabled="disabled" :loading="busy">{{ submitLabel }}</UButton>
        </div>
    </form>
</template>

<style scoped>
.question { display: flex; flex-direction: column; gap: 1rem; }
.question--single { gap: 0.5rem; }
.question__field { display: flex; min-width: 0; flex-direction: column; gap: 0.375rem; margin: 0; padding: 0; border: 0; }
.question__label { padding: 0; font-weight: 500; overflow-wrap: anywhere; }
.question--single .question__label { font-size: 0.9375rem; font-weight: 600; }
.question__optional, .question__hint { font-weight: 400; color: var(--md-on-surface-variant); }
.question__hint { margin: 0; font-size: 0.8125rem; overflow-wrap: anywhere; }
/* Each row is a single target. Long lists scroll without pushing the input away. */
.question__choices {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-auto-rows: max-content;
    gap: 0.375rem;
    max-height: min(21rem, 45dvh);
    overflow-y: auto;
    overscroll-behavior: contain;
    margin-block-start: 0.375rem;
}
.question__choice {
    display: grid;
    grid-template-columns: 1rem minmax(0, 1fr);
    align-items: center;
    column-gap: 0.625rem;
    width: 100%;
    min-height: 2.5rem;
    padding: 0.5rem 0.75rem;
    border-radius: var(--md-border-radius-small);
    text-align: start;
    background: color-mix(in srgb, var(--md-on-surface) 4%, var(--md-surface));
    overflow-wrap: anywhere;
}
.question__choice:hover:not(:disabled) { background: var(--md-surface-hover); }
.question__choice[aria-pressed='true'] { background: color-mix(in srgb, var(--md-primary) 10%, transparent); }
.question__choice:focus-visible { outline-offset: -2px; }
.question__choice::before {
    content: '';
    width: 1rem;
    height: 1rem;
    border: max(1.5px, var(--md-border-width)) solid color-mix(in srgb, var(--md-on-surface) 52%, var(--md-surface));
    border-radius: 50%;
}
.question__choice[data-many]::before { border-radius: min(0.25rem, var(--md-border-radius-small)); }
.question__choice[aria-pressed='true']::before { border: 0.3125rem solid var(--md-primary); }
.question__choice .question__hint { grid-column: 2; }
.question__custom { position: relative; }
.question__custom:has([data-answer]) .question__input { padding-inline-end: 3rem; }
.question__custom [data-answer] {
    position: absolute;
    inset-block: 0;
    inset-inline-end: 0;
    width: 2.75rem;
    height: 100%;
    justify-content: center;
}
/* 16px keeps iOS from zooming into the field. */
.question__input {
    width: 100%;
    min-width: 0;
    min-height: 2.5rem;
    padding: 0.5rem 0.75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius-small);
    background: var(--md-surface);
    color: var(--md-on-surface);
    font-size: 1rem;
    resize: vertical;
}
.question__input::placeholder { color: var(--md-on-surface-variant); }
.question__input[aria-invalid='true'] { border-color: var(--md-error); }
.question__choice:focus-visible, .question__input:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); }
.question__choice:disabled, .question__input:disabled { opacity: 0.6; }
.question__error { margin: 0; font-size: 0.75rem; color: var(--md-error); }
.question__actions { display: flex; flex-wrap: wrap; min-height: 2rem; align-items: center; gap: 0.5rem; }
.question__gap { flex: 1; }
.question__actions [data-answer] { min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
@media (min-width: 640px) and (pointer: fine) { .question__input { font-size: 0.875rem; } }
@media (pointer: coarse) { .question__custom .question__input { min-height: 2.75rem; } }
</style>
