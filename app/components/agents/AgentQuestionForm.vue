<script setup lang="ts">
/** Typed fields an agent asked for. Labels are its own words, shown as text. */
import { computed, nextTick, reactive, ref, useId } from 'vue';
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
const problem = (field: AgentQuestionField) => checked.value ? formProblem(props.fields, input(), field) : undefined;
const mustAnswer = computed(() => props.needsAnswer || questions.value.length === 1);
const empty = computed(() => checked.value && mustAnswer.value && !Object.keys(readAnswers(props.fields, input()) ?? { invalid: true }).length);

/** Words of the owner's own belong with the choices they add to. */
const questions = computed(() => props.fields.filter((field) => !field.noteFor));
const note = (field: AgentQuestionField) => props.fields.find((other) => other.noteFor === field.id);
/** One choice is one tap. */
const oneTap = computed(() => {
    const [field, ...others] = questions.value;
    return !!field && !others.length && field.default === undefined && field.type !== 'multiselect' && pills(field);
});

const inputTypes = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };
/** Few choices show at once. More go in a menu. */
const pills = (field: AgentQuestionField) => field.type === 'boolean' || (!!field.options && field.options.length <= 6);
const long = (field: AgentQuestionField) => field.type === 'text' && !field.format && (field.max ?? 1000) > 200;
const describedBy = (field: AgentQuestionField, index: number) => [
    field.description && `${ids}-${index}-hint`, problem(field) && `${ids}-${index}-error`,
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
function choose(field: AgentQuestionField, event: Event) {
    const { value, selectedOptions } = event.target as HTMLSelectElement;
    values[field.id] = field.type === 'multiselect' ? Array.from(selectedOptions, (option) => option.value) : value;
}
const isPicked = (field: AgentQuestionField, value: string | boolean) => field.type === 'multiselect'
    ? (values[field.id] as string[]).includes(value as string) : values[field.id] === value;
function pick(field: AgentQuestionField, value: string | boolean) {
    const written = note(field);
    if (oneTap.value && !(written && values[written.id])) {
        values[field.id] = value;
        return submit();
    }
    if (field.type !== 'multiselect') values[field.id] = !field.required && values[field.id] === value ? undefined : value;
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
    root.value?.querySelector<HTMLElement>(answers ? 'input, textarea, select, button' : '[aria-invalid="true"], [data-invalid] button')?.focus();
}
</script>

<template>
    <form ref="root" class="question" novalidate @submit.prevent="submit">
        <component :is="pills(field) ? 'fieldset' : 'div'" v-for="(field, index) in questions" :key="field.id"
            class="question__field" :data-invalid="problem(field) ? '' : undefined"
            :aria-describedby="pills(field) ? describedBy(field, index) : undefined">
            <component :is="pills(field) ? 'legend' : 'label'" class="question__label"
                :for="pills(field) ? undefined : `${ids}-${index}`">
                {{ field.label }}<span v-if="!field.required && questions.some((other) => other.required)" class="question__optional"> · optional</span>
            </component>
            <p v-if="field.description" :id="`${ids}-${index}-hint`" class="question__hint">{{ field.description }}</p>

            <div v-if="pills(field)" class="question__choices" :class="{ 'question__choices--detailed': field.options?.some((option) => option.description) }">
                <button v-for="choice in choices(field)" :key="String(choice.value)" type="button" class="question__pill"
                    :aria-pressed="isPicked(field, choice.value)" :disabled="disabled"
                    @click="pick(field, choice.value)">{{ choice.label }}<span v-if="'description' in choice && choice.description"
                        class="question__hint">{{ choice.description }}</span></button>
            </div>
            <select v-else-if="field.options" :id="`${ids}-${index}`" class="question__input" :disabled="disabled"
                :multiple="field.type === 'multiselect'" :aria-required="field.required || undefined"
                :aria-invalid="problem(field) ? 'true' : undefined" :aria-describedby="describedBy(field, index)"
                @change="choose(field, $event)">
                <option v-if="field.type === 'select'" value="" :selected="!values[field.id]">Choose…</option>
                <option v-for="option in field.options" :key="option.value" :value="option.value"
                    :selected="isPicked(field, option.value)">{{ option.label }}</option>
            </select>
            <component :is="long(field) ? 'textarea' : 'input'" v-else :id="`${ids}-${index}`" class="question__input"
                :type="long(field) ? undefined : field.format ? inputTypes[field.format] : 'text'"
                :inputmode="isNumber(field) ? 'decimal' : undefined" :rows="long(field) ? 2 : undefined"
                autocomplete="off" :value="shown(field)" :disabled="disabled" :aria-required="field.required || undefined"
                :aria-invalid="problem(field) ? 'true' : undefined" :aria-describedby="describedBy(field, index)"
                @input="type(field, $event)" @keydown.enter="($event.metaKey || $event.ctrlKey) && submit()" />

            <input v-if="note(field)" class="question__input" type="text" maxlength="8000" autocomplete="off" enterkeyhint="send"
                placeholder="Or write your own answer" :aria-label="`Your own answer to: ${field.label}`"
                :value="values[note(field)!.id]" :disabled="disabled" @input="type(note(field)!, $event)" />
            <p v-if="problem(field)" :id="`${ids}-${index}-error`" class="question__error" role="alert">{{ problem(field) }}</p>
        </component>
        <p v-if="empty" class="question__error" role="alert">{{ questions.length > 1 ? 'Answer at least one question, or skip.' : 'Choose or write an answer.' }}</p>
        <div class="question__actions">
            <UButton v-if="!oneTap || note(questions[0]!)" type="submit" color="primary" size="sm" data-answer :disabled="disabled" :loading="busy">{{ submitLabel }}</UButton>
            <slot />
        </div>
    </form>
</template>

<style scoped>
.question { display: flex; flex-direction: column; gap: 0.75rem; }
.question__field { display: flex; min-width: 0; flex-direction: column; gap: 0.25rem; margin: 0; padding: 0; border: 0; }
.question__label { padding: 0; font-size: 0.8125rem; font-weight: 500; overflow-wrap: anywhere; }
.question__optional, .question__hint { font-weight: 400; color: var(--md-on-surface-variant); }
.question__hint { margin: 0; font-size: 0.75rem; overflow-wrap: anywhere; }
.question__choices { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-top: 0.125rem; }
.question__pill { min-height: 2.25rem; padding: 0.25rem 0.75rem; border: var(--md-border-width, 1px) solid var(--md-outline-variant); border-radius: 999px; background: var(--md-surface); font-size: 0.8125rem; text-align: start; overflow-wrap: anywhere; }
.question__choices--detailed { flex-direction: column; }
.question__choices--detailed .question__pill { display: flex; flex-direction: column; border-radius: var(--md-border-radius-medium, 0.625rem); padding: 0.5rem 0.75rem; }
.question__pill:hover:not(:disabled) { background: var(--md-surface-hover); }
.question__pill[aria-pressed='true'] { border-color: var(--md-primary); background: color-mix(in srgb, var(--md-primary) 14%, var(--md-surface)); color: var(--md-primary); }
/* 16px keeps iOS from zooming into the field. */
.question__input { width: 100%; min-height: 2.25rem; padding: 0.375rem 0.625rem; border: var(--md-border-width, 1px) solid var(--md-outline-variant); border-radius: var(--md-border-radius-small, 0.5rem); background: var(--md-surface); color: var(--md-on-surface); font-size: 1rem; resize: vertical; }
.question__input[aria-invalid='true'] { border-color: var(--md-error); }
.question__pill:focus-visible, .question__input:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); }
.question__pill:disabled, .question__input:disabled { opacity: 0.6; }
.question__error { margin: 0; font-size: 0.75rem; color: var(--md-error); }
.question__actions { display: flex; align-items: center; gap: 0.5rem; }
@media (min-width: 640px) { .question__input { font-size: 0.875rem; } }
</style>
