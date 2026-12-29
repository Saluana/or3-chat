<template>
  <!-- Server-rendered twin of or3-provider-basic-auth's BasicAuthLockPage, so
       the sign-in form is visible at first paint. It uses the same Nuxt UI
       parts and props, so every theme styles it identically, and hands over to
       the provider form once the app mounts (or, while the visitor is typing
       in it, when they act). A div, not a form: pressing Enter before
       hydration must not submit the address in the URL. Before hydration a
       head script records the first action; see basic-auth-early-intent.ts. -->
  <div
    ref="root"
    class="lock-page-auth"
    data-or3-ssr-auth-form
    :data-or3-pending="pendingAction ?? undefined"
    @focusin="focusWithin = true"
    @focusout="onFocusOut"
    @pointerdown="onPointerDown"
  >
    <div @keydown.enter="queueFromEnter">
      <UFormField :label="emailOnly ? 'Email address' : 'Username or email'" name="email" :ui="{ label: 'lock-page-email-label', container: 'lock-page-email-container' }">
        <UInput
          ref="inputField"
          v-model="email"
          :type="emailOnly ? 'email' : 'text'"
          name="email"
          :placeholder="emailOnly ? 'you@example.com' : 'Username or email'"
          :icon="emailOnly ? 'i-lucide-mail' : 'i-lucide-user-round'"
          :autocomplete="emailOnly ? 'email' : 'username'"
          required
          class="w-full"
          style="padding-inline-start: var(--lock-email-inset, 1rem) !important; outline: var(--lock-email-focus, none) !important; outline-offset: 2px"
          :ui="{ base: 'lock-page-email-input', leading: 'lock-page-email-leading', leadingIcon: 'size-5' }"
          data-or3-ssr-email
          data-allow-mismatch="attribute"
        />
      </UFormField>
      <UButton
        block
        type="button"
        size="xl"
        color="neutral"
        trailing-icon="i-lucide-arrow-right"
        class="lock-page-continue"
        :aria-disabled="pendingAction ? 'true' : undefined"
        :ui="{ label: 'tracking-normal', trailingIcon: 'size-5 ms-0' }"
        @click="queue('continue')"
      >
        {{ emailOnly ? 'Continue with email' : 'Continue' }}
      </UButton>
    </div>

    <div class="lock-page-divider" aria-hidden="true"><span>OR</span></div>

    <p class="lock-page-existing">
      Existing account?
      <button
        type="button"
        class="lock-page-sign-in"
        :aria-disabled="pendingAction ? 'true' : undefined"
        @click="queue('sign-in')"
      >
        Sign in
      </button>
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, useTemplateRef } from 'vue';
import { useHead, useRuntimeConfig } from '#imports';
import { BASIC_AUTH_EARLY_INTENT_SCRIPT, takeEarlyBasicAuthIntent } from './basic-auth-early-intent';
import type { BasicAuthFocusTarget, BasicAuthHandoff, BasicAuthPendingAction } from './basic-auth-handoff';

// Older providers only accept email. Invite registration also needs the bound address.
const config = useRuntimeConfig().public;
const emailOnly = config.basicAuthUsernames !== true || config.registrationMode === 'invite_only';

if (import.meta.server) {
  // Runs before the body parses, so the first click or Enter is never lost.
  useHead({ script: [{ key: 'or3-lock-intent', innerHTML: BASIC_AUTH_EARLY_INTENT_SCRIPT, tagPriority: 'critical' }] });
}

/**
 * Read text typed before hydration, so hydrating the field keeps it. The
 * server's empty `value` attribute then differs from the model by design, which
 * the field's `data-allow-mismatch` declares.
 */
function typedBeforeHydration(): string {
  if (import.meta.server || typeof document === 'undefined') return '';
  return document.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')?.value ?? '';
}

const email = shallowRef(typedBeforeHydration());
// An action recorded before hydration renders as pending, matching the markup
// the head script already marked, and is replayed by the provider form.
const pendingAction = shallowRef<BasicAuthPendingAction | null>(takeEarlyBasicAuthIntent());
const root = useTemplateRef<HTMLElement>('root');
// Replacing the focused field mid-typing would close a phone's keyboard, and a
// script cannot reopen it, so the form holds the handoff while it has focus
// and nothing is queued. Focus may predate hydration.
const focusWithin = shallowRef(hasFocusBeforeHydration());
const held = computed(() => focusWithin.value && !pendingAction.value);
let releasePointer: (() => void) | null = null;
const inputField = useTemplateRef<{ inputRef?: HTMLInputElement | null } | null>('inputField');

/** The provider form replays the first action once it mounts; later clicks are ignored. */
function queue(action: BasicAuthPendingAction): void {
  pendingAction.value ??= action;
}

/** Enter in the field or on the primary button continues, as in the provider's form. */
function queueFromEnter(event: KeyboardEvent): void {
  if (event.isComposing) return;
  event.preventDefault();
  queue('continue');
}

function hasFocusBeforeHydration(): boolean {
  if (import.meta.server || typeof document === 'undefined') return false;
  const active = document.activeElement;
  return Boolean(active && document.querySelector('[data-or3-ssr-auth-form]')?.contains(active));
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  settleFocus();
}

/**
 * Release the hold once focus has really left. A press on one of the form's
 * buttons blurs the field before its click arrives (Safari never focuses
 * buttons), so wait until the press ends and its click has queued an action.
 */
function settleFocus(): void {
  if (releasePointer) return;
  setTimeout(() => {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    focusWithin.value = Boolean(active && root.value?.contains(active));
  }, 0);
}

function onPointerDown(): void {
  if (releasePointer || typeof document === 'undefined') return;
  const release = () => {
    document.removeEventListener('pointerup', release, true);
    document.removeEventListener('pointercancel', release, true);
    releasePointer = null;
    settleFocus();
  };
  releasePointer = release;
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
}

onBeforeUnmount(() => {
  if (!releasePointer || typeof document === 'undefined') return;
  document.removeEventListener('pointerup', releasePointer, true);
  document.removeEventListener('pointercancel', releasePointer, true);
  releasePointer = null;
});

function inputElement(): HTMLInputElement | null {
  return inputField.value?.inputRef ?? null;
}

function focusedControl(input: HTMLInputElement | null): BasicAuthFocusTarget | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (!active || !root.value?.contains(active)) return null;
  if (active === input) return 'email';
  if (active.closest('.lock-page-continue')) return 'continue';
  if (active.closest('.lock-page-sign-in')) return 'sign-in';
  return null;
}

defineExpose({
  /** True while the visitor is in the form and has not acted yet. */
  held,
  /** Everything the provider form needs to continue where the visitor is. */
  snapshot(): BasicAuthHandoff {
    const input = inputElement();
    return {
      email: input?.value ?? email.value,
      focus: focusedControl(input),
      pendingAction: pendingAction.value,
    };
  },
});
</script>

<style scoped>
/* Mirrors BasicAuthLockPage.client.vue in or3-provider-basic-auth; keep both in step. */
.lock-page-divider,
.lock-page-auth :deep(.lock-page-email-leading) {
  display: none;
}

.lock-page-auth :deep(.lock-page-email-label) {
  padding-inline: 0;
  font-size: 0.875rem;
  line-height: 1.5;
  color: var(--md-on-surface);
}

.lock-page-auth :deep(.lock-page-email-container) {
  margin-top: 0.375rem;
}

.lock-page-auth :deep(.lock-page-email-input) {
  height: 3rem;
  padding-inline: 1rem;
  border: 1px solid var(--md-outline-variant, var(--md-border-color));
  border-radius: var(--md-border-radius);
  background: var(--md-surface);
  font-size: 1rem;
  box-shadow: none;
}

.lock-page-auth :deep(.lock-page-email-input:focus-visible) {
  --lock-email-focus: 2px solid var(--md-primary);
}

.lock-page-auth :deep(.lock-page-continue) {
  margin-top: 0.875rem;
  min-height: 3.25rem;
  gap: 0.75rem;
  border-radius: var(--md-border-radius);
  background: var(--md-on-surface);
  color: var(--md-surface);
  font-size: 1rem;
  font-weight: 500;
  box-shadow: none;
}

.lock-page-auth :deep(.lock-page-continue:hover) {
  background: color-mix(in srgb, var(--md-on-surface) 90%, var(--md-surface));
}

.lock-page-existing {
  margin-top: 0.75rem;
  text-align: center;
  font-size: 0.875rem;
  color: var(--md-on-surface-variant);
}

/* A plain inline button: the theme's UButton padding would split it from the question. */
.lock-page-sign-in {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding-inline: 0.125rem;
  border-radius: 0.25rem;
  font: inherit;
  font-weight: 500;
  color: var(--md-on-surface);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
  text-underline-offset: 4px;
  cursor: pointer;
  transition: text-decoration-color 150ms ease;
}

.lock-page-sign-in:hover {
  text-decoration-color: currentColor;
}

.lock-page-sign-in:focus-visible {
  outline: 2px solid var(--md-primary);
  outline-offset: 2px;
}

/* Acknowledges an action made while the provider form is still loading. The
   head script sets the same attribute before hydration. */
.lock-page-auth[data-or3-pending='continue'] :deep(.lock-page-continue),
.lock-page-auth[data-or3-pending='sign-in'] .lock-page-sign-in {
  cursor: progress;
  opacity: 0.8;
}

@media (width < 80rem) {
  .lock-page-auth {
    --lock-email-inset: 3rem;
  }

  .lock-page-auth :deep(.lock-page-email-label) {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .lock-page-auth :deep(.lock-page-email-leading) {
    display: flex;
    padding-inline-start: 1rem;
    color: #8492a3;
  }

  .lock-page-auth :deep(.lock-page-email-container) {
    margin-top: 0 !important;
  }

  .lock-page-auth :deep(.lock-page-email-input) {
    height: clamp(2.75rem, 6.2svh, 3.125rem);
    padding-inline-start: 3rem;
    border: 1px solid color-mix(in srgb, var(--lock-muted, #667385) 22%, transparent);
    border-radius: 0.875rem;
    background: color-mix(in srgb, var(--lock-card, #fff) 80%, transparent);
    color: var(--lock-ink, #0c1420);
    font-size: 1rem;
  }

  .lock-page-auth :deep(.lock-page-email-input::placeholder) {
    color: #8592a3;
  }

  .lock-page-auth :deep(.lock-page-continue) {
    min-height: clamp(2.75rem, 6.5svh, 3.25rem);
    margin-top: 0.625rem;
    border-radius: 1rem;
    background: #0d1115;
    color: #fff;
    box-shadow: 0 8px 14px -8px rgb(31 56 74 / 40%);
    font-size: 1rem;
    font-weight: 600;
  }

  .lock-page-auth :deep(.lock-page-continue:hover) {
    background: #242e38;
  }

  /* A dark slab disappears on the dark card, so the call to action turns light. */
  .dark .lock-page-auth :deep(.lock-page-continue) {
    background: #eef3f6;
    color: #0d1115;
    box-shadow: none;
  }

  .dark .lock-page-auth :deep(.lock-page-continue:hover) {
    background: #ffffff;
  }

  .lock-page-divider {
    display: flex;
    align-items: center;
    gap: 0.8125rem;
    margin-top: clamp(1rem, 3svh, 1.5rem);
    color: var(--lock-muted, #667385);
    font-size: 0.6875rem;
    line-height: 0.9375rem;
    letter-spacing: 0.08em;
  }

  .lock-page-divider::before,
  .lock-page-divider::after {
    height: 1px;
    flex: 1;
    background: color-mix(in srgb, var(--lock-muted, #667385) 24%, transparent);
    content: '';
  }

  .lock-page-existing {
    margin-top: 0.5rem;
    font-size: 0.875rem;
    color: var(--lock-muted, #667385);
  }

  .lock-page-sign-in {
    font-weight: 600;
    color: var(--lock-ink, #0c1420);
  }
}

@media (width < 35rem) and (height <= 38.75rem) {
  .lock-page-divider {
    margin-top: 0.625rem;
  }

  .lock-page-existing {
    margin-top: 0;
  }
}

@media (width >= 35rem) and (width < 80rem) and (height <= 31.25rem) {
  .lock-page-divider {
    margin-top: 0.625rem;
  }

  .lock-page-existing {
    margin-top: 0;
  }
}
</style>
