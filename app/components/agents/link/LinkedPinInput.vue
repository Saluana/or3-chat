<script setup lang="ts">
/**
 * Six boxes over one real field, so paste, the one-time keyboard and a screen reader work as they do
 * anywhere else. The digits are never shown.
 */
import { ref } from 'vue';

defineProps<{ label: string; disabled?: boolean; invalid?: boolean; describedby?: string }>();
const emit = defineEmits<{ complete: [pin: string] }>();

const input = ref<HTMLInputElement>();
const count = ref(0);
// The next box always represents the end. Keep select-all available for replacing the PIN.
function alignCaret() {
    const field = input.value;
    if (field && field.selectionStart === field.selectionEnd && field.selectionEnd !== field.value.length) {
        field.setSelectionRange(field.value.length, field.value.length);
    }
}
function onInput(event: Event) {
    const field = event.target as HTMLInputElement;
    // Not `maxlength`: a pasted "493 817" would lose its last digit to the space.
    const digits = field.value.replace(/\D/g, '').slice(0, 6);
    field.value = digits;
    count.value = digits.length;
    if (digits.length === 6) emit('complete', digits);
}
defineExpose({
    clear() {
        if (input.value) input.value.value = '';
        count.value = 0;
    },
    focus: () => input.value?.focus({ preventScroll: true }),
});
</script>

<template>
    <div class="linked-pin" :data-invalid="invalid || undefined">
        <input ref="input" class="linked-pin__input" type="password" inputmode="numeric" pattern="[0-9]*"
            autocomplete="one-time-code" :aria-label="label" :aria-invalid="invalid || undefined"
            :aria-describedby="describedby" :disabled="disabled" @input="onInput"
            @click="alignCaret" @keyup="alignCaret" @beforeinput="alignCaret" />
        <span v-for="index in 6" :key="index" class="linked-pin__box" aria-hidden="true"
            :data-filled="index <= count || undefined" :data-next="index === Math.min(count + 1, 6) || undefined" />
    </div>
</template>

<style scoped>
.linked-pin {
    /* A full touch target, even where the interface is scaled down. */
    --linked-pin-size: calc(44px / var(--app-ui-zoom, 1));
    position: relative;
    display: grid;
    grid-template-columns: repeat(6, minmax(0, var(--linked-pin-size)));
    justify-content: center;
    gap: 0.375rem;
    width: 100%;
    max-width: calc(6 * var(--linked-pin-size) + 5 * 0.375rem);
}
/* Over the boxes, so a tap or a long press on them reaches the field. 16px keeps iOS from zooming. */
.linked-pin__input {
    position: absolute;
    z-index: 1;
    inset: 0;
    width: 100%;
    border: 0;
    background: transparent;
    color: transparent;
    caret-color: transparent;
    font-size: 16px;
    outline: none;
}
.linked-pin__input::selection { background: transparent; }
.linked-pin__box {
    display: flex;
    align-items: center;
    justify-content: center;
    height: var(--linked-pin-size);
    /* No fill of its own, so it sits on whatever the theme draws behind it. */
    border: max(1px, var(--md-border-width)) solid color-mix(in srgb, var(--md-on-surface) 28%, transparent);
    border-radius: var(--md-border-radius-small);
}
.linked-pin__box[data-filled]::after {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--md-on-surface);
}
.linked-pin__input:focus ~ .linked-pin__box[data-next] {
    border-color: var(--md-primary);
    outline: var(--app-focus-ring-width) solid color-mix(in srgb, var(--md-focus-ring) 45%, transparent);
}
.linked-pin[data-invalid] .linked-pin__box { border-color: var(--md-error); }
.linked-pin__input:disabled ~ .linked-pin__box { opacity: 0.55; }
</style>
