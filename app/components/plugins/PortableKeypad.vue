<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import type { PortableUiNode } from '~~/shared/plugins/isolation/ui-primitives';

type Keypad = Extract<PortableUiNode, { type: 'keypad' }>;
type Key = Keypad['keys'][number];

const props = defineProps<{
    node: Keypad;
    modelValue: string;
    disabled?: boolean;
    liveUpdating?: boolean;
}>();
const emit = defineEmits<{ edit: [value: string]; action: [action: string] }>();
const fieldId = useId();
const surface = ref<HTMLElement>();
const input = ref<HTMLInputElement>();
const advanced = ref(false);
const narrow = ref(false);
useResizeObserver(surface, ([entry]) => {
    if (entry) narrow.value = entry.contentRect.width < 490;
});
const allKeys = computed(() => [...props.node.keys, ...(props.node.extra?.keys ?? [])]);
const suffixes = computed(() => allKeys.value.flatMap(key => key.suffix ? [key.suffix] : []));
const copied = ref('');
const submitted = ref<string>();
const editingLocked = computed(() => props.disabled && !props.liveUpdating);
const buttons = computed(() => {
    if (!advanced.value || !props.node.extra) return [props.node.keys];
    return narrow.value ? [props.node.extra.keys] : [props.node.extra.keys, props.node.keys];
});
let copyTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(copyTimer));
watch(() => props.node.error, error => { if (error) submitted.value = undefined; });
watch(() => props.modelValue, value => { if (value !== submitted.value) submitted.value = undefined; });

function submit() {
    if (props.disabled) return;
    submitted.value = props.modelValue;
    emit('action', props.node.onSubmit);
}

function edit(value: string, caret: number) {
    submitted.value = undefined;
    if (value.length > (props.node.maxLength ?? 4096)) return;
    emit('edit', value);
    nextTick(() => input.value?.setSelectionRange(caret, caret));
}

function insert(text: string, suffix?: string) {
    let value = props.modelValue;
    let start = input.value?.selectionStart ?? value.length;
    let end = input.value?.selectionEnd ?? start;
    const after = props.node.afterSubmit;
    if (after && submitted.value !== undefined && !props.node.error) {
        value = after.continueWith.includes(text) ? after.prefix : '';
        start = end = value.length;
    }
    if (suffixes.value.includes(text) && start === end && value.startsWith(text, start)) {
        input.value?.setSelectionRange(start + text.length, start + text.length);
        return;
    }
    if (suffix) {
        const selection = value.slice(start, end);
        const enclosed = text + selection + suffix;
        edit(value.slice(0, start) + enclosed + value.slice(end), start + (selection ? enclosed.length : text.length));
        return;
    }
    edit(value.slice(0, start) + text + value.slice(end), start + text.length);
}

function backspace() {
    if (editingLocked.value) return;
    const value = props.modelValue;
    const end = input.value?.selectionEnd ?? value.length;
    const start = input.value?.selectionStart ?? end;
    const from = start === end ? Math.max(0, start - 1) : start;
    const pair = start === end && allKeys.value.find(key => key.insert && key.suffix
        && value.slice(0, start).endsWith(key.insert) && value.startsWith(key.suffix, end));
    edit(value.slice(0, from) + value.slice(end + (pair ? pair.suffix!.length : 0)), from);
}

function press(key: Key, fromExtra = false) {
    if (editingLocked.value) return;
    if (key.edit === 'submit') submit();
    else if (key.edit === 'clear') edit('', 0);
    else if (key.edit === 'backspace') backspace();
    else if (key.insert !== undefined) insert(key.insert, key.suffix);
    if (fromExtra && narrow.value) {
        advanced.value = false;
        nextTick(() => surface.value?.focus({ preventScroll: true }));
    }
}

function keyboard(event: KeyboardEvent) {
    if (editingLocked.value || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const field = event.target === input.value;
    const bound = allKeys.value.find(key => key.shortcut === event.key);
    if (bound) {
        event.preventDefault();
        press(bound);
    } else if (event.key === 'Enter' && (field || event.target === surface.value)) {
        event.preventDefault();
        submit();
    } else if (event.key === 'Backspace' && !field) {
        event.preventDefault();
        backspace();
    } else if (event.key.length === 1 && event.key !== ' ' &&
        (!field || submitted.value !== undefined || suffixes.value.includes(event.key))) {
        event.preventDefault();
        insert(event.key);
        if (!field) input.value?.focus({ preventScroll: true });
    }
}

async function copy() {
    try {
        if (!props.node.copyable || props.node.result === undefined) return;
        await navigator.clipboard.writeText(props.node.result);
        copied.value = 'Copied';
    } catch {
        copied.value = 'Copy failed';
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copied.value = ''; }, 1800);
}
</script>

<template>
    <section ref="surface" class="keypad" tabindex="-1" :aria-label="node.label" data-portable-keypad @keydown="keyboard">
        <header class="keypad-heading">
            <h2>{{ node.label }}</h2>
            <div v-if="node.extra" class="keypad-modes" role="group" aria-label="Keypad mode">
                <button type="button" :aria-pressed="!advanced" @click="advanced = false">{{ node.extra.primaryLabel }}</button>
                <button type="button" :aria-pressed="advanced" @click="advanced = true">{{ node.extra.label }}</button>
            </div>
        </header>
        <div class="keypad-screen">
            <div class="keypad-caption">
                <label :for="fieldId">{{ node.inputLabel }}</label>
                <button v-if="node.option" class="keypad-option" type="button" :disabled="disabled"
                    :aria-label="node.option.label" :title="node.option.label"
                    @click="emit('action', node.option.action)">
                    {{ node.option.text }} <UIcon name="i-lucide-repeat-2" aria-hidden="true" />
                </button>
            </div>
            <div class="keypad-field">
                <input :id="fieldId" ref="input" :value="modelValue" :disabled="editingLocked"
                    type="text" :maxlength="node.maxLength ?? 4096" spellcheck="false" autocomplete="off" autocapitalize="off"
                    enterkeyhint="done" :placeholder="node.placeholder" :aria-invalid="!!node.error"
                    :aria-describedby="node.error ? fieldId + '-error' : undefined" :data-portable-field="node.id"
                    @pointerdown="submitted = undefined" @input="emit('edit', ($event.target as HTMLInputElement).value)" />
                <button type="button" class="keypad-icon-button" :disabled="editingLocked || !modelValue"
                    aria-label="Backspace" title="Backspace" @click="backspace">
                    <UIcon name="i-lucide-delete" aria-hidden="true" />
                </button>
            </div>
            <div v-if="node.result !== undefined" class="keypad-answer">
                <output :for="fieldId" aria-label="Result" aria-live="polite"
                    :class="{ compact: node.result.length > 12 }">{{ node.result }}</output>
                <button v-if="node.copyable !== undefined" class="keypad-icon-button" type="button" :disabled="!node.copyable"
                    :aria-label="copied || 'Copy result'" :title="copied || 'Copy result'" @click="copy">
                    <UIcon :name="copied === 'Copied' ? 'i-lucide-check' : 'i-lucide-copy'" aria-hidden="true" />
                </button>
                <span class="sr-only" role="status">{{ copied }}</span>
            </div>
            <p v-if="node.error" :id="fieldId + '-error'" class="keypad-error" role="alert">{{ node.error }}</p>
        </div>
        <div class="keypad-banks" :class="{ 'has-extra': buttons.length > 1 }">
            <div v-for="keys in buttons" :key="keys === node.keys ? 'standard' : 'extra'"
                class="keypad-grid" :class="{ 'keypad-functions': keys !== node.keys }"
                :style="{ gridTemplateColumns: 'repeat(' + node.columns + ', minmax(0, 1fr))' }">
                <button v-for="(key, index) in keys" :key="index" class="keypad-key" type="button"
                    :data-tone="key.edit === 'submit' ? 'submit' : key.tone ?? 'neutral'"
                    :aria-label="key.label" :title="key.label === key.text ? undefined : key.label"
                    :disabled="key.edit === 'submit' ? disabled : editingLocked" @click="press(key, keys !== node.keys)">
                    {{ key.text }}
                </button>
            </div>
        </div>
    </section>
</template>

<style scoped>
.keypad {
    --key-radius: var(--md-border-radius-small, 8px);
    --key-border: color-mix(in srgb, var(--ui-text) 14%, var(--ui-bg));
    container-type: inline-size;
    display: grid;
    gap: 12px;
    min-width: 0;
    color: var(--ui-text);
}
.keypad-heading, .keypad-caption, .keypad-field, .keypad-answer, .keypad-modes {
    display: flex;
    align-items: center;
}
.keypad-heading {
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding-bottom: 3px;
}
.keypad-heading h2 {
    margin: 0;
    font-size: clamp(1.4rem, 5.5cqi, 2rem);
    line-height: 1.15;
    letter-spacing: -.035em;
    font-weight: 650;
}
.keypad-modes {
    padding: 3px;
    border: 1px solid var(--key-border);
    border-radius: var(--key-radius);
    background: var(--ui-bg-muted);
}
.keypad-modes button {
    padding: 6px 9px;
    min-height: 32px;
    border: 1px solid transparent;
    border-radius: max(0px, calc(var(--key-radius) - 3px));
    color: var(--ui-text-muted);
    font: inherit;
    font-size: .77rem;
    font-weight: 550;
    line-height: 1;
}
.keypad-modes button[aria-pressed=true] {
    background: var(--ui-bg);
    color: var(--ui-text);
    border-color: var(--key-border);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--ui-text) 7%, transparent);
}
.keypad-screen {
    padding: clamp(12px, 4cqi, 22px);
    border: 1px solid color-mix(in srgb, var(--ui-primary) 11%, var(--key-border));
    border-radius: var(--md-border-radius-large, var(--key-radius));
    background: color-mix(in srgb, var(--ui-primary) 4%, var(--ui-bg));
}
.keypad-caption { justify-content: space-between; gap: 10px; }
.keypad-caption label {
    font-size: .75rem;
    font-weight: 600;
    color: var(--ui-text-muted);
    letter-spacing: .015em;
}
.keypad-option {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding-inline: 7px;
    border: 1px solid var(--key-border);
    border-radius: var(--key-radius);
    background: var(--ui-bg);
    font-size: .68rem;
    letter-spacing: .06em;
    font-weight: 650;
}
.keypad-option span { font-size: .85rem; }
.keypad-field { gap: 6px; }
.keypad-field input {
    flex: 1;
    min-width: 0;
    height: 40px;
    padding: 2px;
    border: 0;
    border-radius: 2px;
    outline-offset: 1px;
    background: transparent;
    color: var(--ui-text);
    font: inherit;
    font-size: max(1rem, .99em);
    font-variant-numeric: tabular-nums;
}
.keypad-field input::placeholder { color: var(--ui-text-muted); }
.keypad-icon-button {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: var(--key-radius);
    color: var(--ui-text-muted);
    font-size: 1rem;
}
.keypad-answer {
    justify-content: flex-end;
    align-items: flex-end;
    gap: 8px;
    min-height: 52px;
    margin-top: 2px;
}
.keypad-answer output {
    min-width: 0;
    text-align: right;
    overflow-wrap: anywhere;
    font-size: clamp(2.2rem, 10cqi, 3.8rem);
    font-weight: 540;
    font-variant-numeric: tabular-nums lining-nums;
    line-height: 1.06;
    letter-spacing: -.045em;
}
.keypad-answer output.compact { font-size: clamp(1.42rem, 6.6cqi, 2.5rem); }
.keypad-error { margin: 10px 0 0; color: var(--ui-error); font-size: .875rem; }
.keypad-banks, .keypad-grid { display: grid; gap: 7px; }
.keypad-grid { align-content: start; }
.keypad-key {
    display: grid;
    place-items: center;
    min-width: 0;
    min-height: clamp(46px, 10cqi, 60px);
    padding: 6px 3px;
    border: 1px solid var(--key-border);
    border-radius: var(--key-radius);
    background: var(--ui-bg);
    color: var(--ui-text);
    font-size: 1.22rem;
    font-weight: 525;
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
    overflow-wrap: anywhere;
    touch-action: manipulation;
    transition: background-color 100ms ease, transform 100ms ease;
}
.keypad-key[data-tone=utility] {
    background: var(--ui-bg-muted);
    font-size: 1rem;
}
.keypad-key[data-tone=accent] {
    background: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-bg));
    border-color: color-mix(in srgb, var(--ui-primary) 25%, var(--key-border));
    color: var(--ui-text);
}
.keypad-key[data-tone=submit] {
    background: var(--ui-primary);
    border-color: var(--ui-primary);
    color: var(--md-on-primary, var(--ui-text-inverted));
    font-size: 1.4rem;
}
.keypad-functions .keypad-key {
    min-height: 44px;
    font-size: .9rem;
    font-weight: 500;
    border-color: transparent;
    background: transparent;
}
.keypad-functions {
    gap: 3px;
    padding: 4px;
    border: 1px solid var(--key-border);
    border-radius: var(--key-radius);
    background: color-mix(in srgb, var(--ui-bg-muted) 65%, var(--ui-bg));
}
.keypad button { cursor: pointer; }
.keypad button:disabled { cursor: default; opacity: .55; }
.keypad button:focus-visible, .keypad input:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}
.keypad-key:active:not(:disabled) { transform: translateY(1px); }
@media (hover: hover) {
    .keypad-key:hover:not(:disabled), .keypad-option:hover:not(:disabled), .keypad-icon-button:hover:not(:disabled) {
        box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--ui-primary) 35%, transparent);
    }
}
@container (min-width: 490px) {
    .keypad-banks.has-extra { grid-template-columns: 1fr 1.15fr; gap: 12px; }
    .keypad-banks.has-extra .keypad-grid { align-content: stretch; grid-auto-rows: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
    .keypad-key { transition: none; }
    .keypad-key:active:not(:disabled) { transform: none; }
}
</style>
