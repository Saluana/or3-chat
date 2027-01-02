<template>
    <div
        ref="cardRoot"
        :style="[visibleCardStyle, { '--welcome-drag': `${offset}px` }]"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        :aria-describedby="descriptionId"
        tabindex="-1"
        class="welcome-card flex min-h-0 flex-col overflow-hidden outline-none"
        :class="{ 'welcome-dragging': isDragging }"
        data-no-tab-swipe
        data-welcome-card
        @keydown="onCardKeydown"
    >
        <div v-if="mobile" v-bind="handleProps" class="welcome-handle" aria-hidden="true" />
        <UButton
            variant="ghost"
            color="neutral"
            size="md"
            square
            :icon="iconClose"
            aria-label="Dismiss welcome"
            class="welcome-card-dismiss"
            @click="onDismiss"
        />
        <div class="welcome-body min-h-0 overflow-y-auto overscroll-contain">
            <div class="welcome-art" aria-hidden="true">
                <svg viewBox="0 0 364 112" fill="none">
                    <g stroke="currentColor" stroke-linecap="round">
                        <path opacity=".34" d="M12 56h340M44 26h19c22 0 23 30 45 30m148 0c22 0 23-30 45-30h19M44 86h19c22 0 23-30 45-30m148 0c22 0 23 30 45 30h19" />
                        <path opacity=".2" d="M64 10h12c19 0 17 34 39 34m134 0c22 0 20-34 39-34h12M64 102h12c19 0 17-34 39-34m134 0c22 0 20 34 39 34h12" />
                    </g>
                    <g fill="currentColor" opacity=".62">
                        <circle cx="48" cy="26" r="2.5"/><circle cx="68" cy="56" r="2"/>
                        <circle cx="56" cy="86" r="2"/><circle cx="305" cy="26" r="2"/>
                        <circle cx="325" cy="56" r="2"/><circle cx="296" cy="86" r="2.5"/>
                    </g>
                    <path stroke="currentColor" stroke-width="1.5" stroke-dasharray="2 4" stroke-linecap="round" d="M146 56h72"/>
                    <path fill="currentColor" d="M182 47c1.4 6.4 2.6 7.6 9 9-6.4 1.4-7.6 2.6-9 9-1.4-6.4-2.6-7.6-9-9 6.4-1.4 7.6-2.6 9-9Z" />
                </svg>
                <span class="welcome-mark"><img src="/logos/logo-192.png" width="42" height="42" alt="" /></span>
                <span class="welcome-mark"><UIcon name="simple-icons:openrouter" class="size-9" /></span>
            </div>
            <div class="welcome-intro">
                <h2 :id="titleId" class="welcome-card-title wrap-anywhere">
                    Welcome to {{ siteName }}
                </h2>
                <p v-if="!browserStep" :id="descriptionId" class="welcome-card-copy">
                    {{ welcomeDescription }}
                </p>
                <p
                    v-else
                    :id="descriptionId"
                    :key="browserStep"
                    class="welcome-card-copy"
                    :class="{ 'welcome-card-problem': browserStep !== 'waiting' }"
                    :role="browserStep === 'waiting' ? 'status' : 'alert'"
                    data-browser-step
                >
                    {{ browserText }}
                </p>
            </div>
            <UButton
                block
                color="primary"
                variant="solid"
                size="lg"
                class="welcome-card-connect"
                :loading="isConnecting"
                @click="onConnect"
            >
                {{ connectLabel }}
                <UIcon :name="iconNext" class="size-5 shrink-0" aria-hidden="true" />
            </UButton>
            <UButton
                v-if="browserStep === 'waiting'"
                block
                color="neutral"
                variant="subtle"
                size="sm"
                class="welcome-card-key-toggle welcome-card-disclosure"
                :disabled="isConnecting"
                data-cancel-connect
                @click="onCancelConnect"
            >
                Cancel
            </UButton>
            <UButton
                v-else
                block
                color="neutral"
                variant="subtle"
                size="sm"
                class="welcome-card-key-toggle welcome-card-disclosure"
                :aria-expanded="showExistingKey"
                aria-controls="chat-welcome-existing-key"
                @click="showExistingKey = !showExistingKey"
            >
                <UIcon :name="iconKey" class="size-5 shrink-0" aria-hidden="true" />
                Use an existing API key
            </UButton>
            <div v-if="showExistingKey && browserStep !== 'waiting'" id="chat-welcome-existing-key" class="mt-3">
                <div class="flex items-center gap-2">
                    <UInput
                        v-model="pasteValue"
                        type="password"
                        placeholder="sk-or-..."
                        autocomplete="off"
                        autocapitalize="off"
                        :spellcheck="false"
                        aria-label="OpenRouter API key"
                        :aria-invalid="Boolean(pasteError)"
                        :aria-describedby="pasteError ? pasteErrorId : undefined"
                        class="flex-1 min-w-0"
                        size="lg"
                        @update:model-value="pasteError = ''"
                        @keyup.enter="onSavePaste"
                    />
                    <UButton
                        color="primary"
                        variant="soft"
                        :disabled="!pasteValue.trim() || isSavingPaste"
                        :loading="isSavingPaste"
                        @click="onSavePaste"
                    >
                        Save
                    </UButton>
                </div>
                <p
                    v-if="pasteError"
                    :id="pasteErrorId"
                    class="mt-2 text-sm leading-relaxed text-[var(--md-error)]"
                    role="alert"
                >
                    {{ pasteError }}
                </p>
            </div>
            <div class="welcome-support">
                <UButton
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    class="welcome-card-learn-more welcome-card-disclosure"
                    aria-label="How your API key is handled"
                    :aria-expanded="showKeyDetails"
                    aria-controls="chat-welcome-key-details"
                    @click="showKeyDetails = !showKeyDetails"
                >
                    <UIcon :name="iconLock" class="size-4 shrink-0" aria-hidden="true" />
                    How your API key is handled
                    <UIcon :name="showKeyDetails ? iconUp : iconDown" class="size-4 shrink-0" aria-hidden="true" />
                </UButton>
            </div>
            <div v-if="showKeyDetails" id="chat-welcome-key-details" class="welcome-card-key-details">
                <p v-if="runtimeConfig.public.authProvider === 'mac-remote'">
                    The Mac hosting this workspace saves your key for your account. Only connect if you trust the host.
                </p>
                <p v-else-if="cloudMode">
                    Your key is stored encrypted on this {{ siteName }} server for your account and used only for your AI requests to OpenRouter.
                </p>
                <p v-else-if="onMac">
                    This app saves your key and sends it only to OpenRouter with your AI requests.
                </p>
                <p v-else>
                    Your key is saved in this browser and sent with AI requests to OpenRouter, directly or through this {{ siteName }} server.
                </p>
                <a
                    href="https://openrouter.ai/keys"
                    target="_blank"
                    rel="noopener"
                    class="welcome-card-manage-keys mt-2 inline-block underline underline-offset-4 hover:no-underline"
                    >Manage keys at OpenRouter</a
                >
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { presentError } from '~~/shared/errors';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRuntimeConfig, useToast } from '#imports';
import { useIcon } from '~/composables/useIcon';
import { useMediaQuery } from '@vueuse/core';
import { useVisibleDialogFrame } from '~/composables/ui/useDialogViewport';
import { useBottomSheetDrag } from '~/composables/ui/useBottomSheetDrag';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
import { persistUserApiKey } from '~/core/auth/useUserApiKey';

const emit = defineEmits<{
    (e: 'dismiss'): void;
}>();

const iconClose = useIcon('ui.close');
const iconLock = useIcon('ui.lock');
const iconKey = useIcon('connectors.key');
const iconNext = useIcon('glyph.arrow-right');
const iconUp = useIcon('ui.chevron.up');
const iconDown = useIcon('ui.chevron.down');

const mobile = useMediaQuery('(max-width: 767px)');
const { offset, isDragging, handleProps, reset } = useBottomSheetDrag(mobile, dismissFromBackdrop);
const visibleFrame = useVisibleDialogFrame();
const visibleCardStyle = computed(() => {
    const frame = visibleFrame.value;
    if (!frame) return;
    // The teleported sheet tracks Safari's keyboard and visual viewport pan.
    return {
        '--welcome-top': `calc(${frame.top}px / var(--app-ui-zoom, 1))`,
        '--welcome-height': `calc(${frame.height}px / var(--app-ui-zoom, 1))`,
    };
});

const toast = useToast();
const runtimeConfig = useRuntimeConfig();
const siteName = computed(
    () => runtimeConfig.public?.branding?.appName ?? 'OR3'
);
const welcomeDescription = 'Connect OpenRouter to start chatting.';
const cloudMode = runtimeConfig.public.ssrAuthEnabled === true;

const titleId = 'chat-welcome-title';
const descriptionId = 'chat-welcome-description';
const pasteErrorId = 'chat-welcome-paste-error';

const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const cardRoot = ref<HTMLElement | null>(null);
const previouslyFocusedEl = ref<HTMLElement | null>(null);

const onMac = agentClientKind() === 'desktop';
const { startLogin, cancelLogin, isLoggingIn, browserStep } = useOpenRouterAuth({ shown: () => true });
const isConnecting = computed(() => isLoggingIn.value);
// In the Mac app connecting goes on in another program, and this card stays.
const browserText = computed(() => {
    if (browserStep.value === 'offline') return 'You’re offline. Reconnect and try again.';
    if (browserStep.value === 'failed') return 'OpenRouter wasn’t connected. Try again or use an API key.';
    return isConnecting.value ? 'Saving your connection…' : 'Continue in your browser. This message closes when you’re connected.';
});
const connectLabel = computed(() => {
    if (!browserStep.value) return 'Connect with OpenRouter';
    if (browserStep.value !== 'waiting') return 'Try again';
    return isConnecting.value ? 'Connecting' : 'Open the browser again';
});

const pasteValue = ref('');
const pasteError = ref('');
const isSavingPaste = ref(false);
const showExistingKey = ref(false);
const showKeyDetails = ref(false);

function getFocusableElements(): HTMLElement[] {
    if (!cardRoot.value) return [];
    return Array.from(
        cardRoot.value.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
    ).filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1);
}

function focusPrimaryCta(): void {
    const focusable = getFocusableElements();
    // Prefer the primary connect button (first non-dismiss control).
    const primary =
        focusable.find(
            (el) =>
                el.getAttribute('aria-label') !== 'Dismiss welcome' &&
                el.tagName === 'BUTTON'
        ) ?? focusable[0];
    (primary ?? cardRoot.value)?.focus();
}

function onCardKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
        event.preventDefault();
        onDismiss();
        return;
    }

    if (event.key !== 'Tab') return;

    const focusable = getFocusableElements();
    if (focusable.length === 0) {
        event.preventDefault();
        cardRoot.value?.focus();
        return;
    }

    const index = focusable.indexOf(document.activeElement as HTMLElement);
    const current = index < 0 && event.shiftKey ? 0 : index;
    const next = (current + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
    event.preventDefault();
    focusable[next]?.focus();
    focusable[next]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

async function onConnect(): Promise<void> {
    await startLogin();
    await nextTick();
    // The loading state blurs the button; a failed start must not leave focus
    // on the page behind this modal card, where Escape and Tab stop working.
    if (!isLoggingIn.value && document.activeElement === document.body) focusPrimaryCta();
}

async function onCancelConnect(): Promise<void> {
    void cancelLogin();
    await nextTick();
    focusPrimaryCta();
}

// A stray tap or pull on the sheet must not throw away a key being entered, or how connecting went.
function dismissFromBackdrop(): void {
    if (pasteValue.value || isSavingPaste.value || isConnecting.value || browserStep.value) {
        reset();
        return;
    }
    onDismiss();
}

defineExpose({ dismissFromBackdrop });

function onDismiss(): void {
    emit('dismiss');
}

async function onSavePaste(): Promise<void> {
    if (isSavingPaste.value) return;
    pasteError.value = '';
    isSavingPaste.value = true;
    try {
        await persistUserApiKey(pasteValue.value);
        toast.add({
            title: 'OpenRouter connected',
            description: 'Your API key was saved. You can start chatting now.',
            color: 'primary',
            duration: 4000,
        });
        pasteValue.value = '';
    } catch (error) {
        pasteError.value =
            presentError(error, { code: 'ERR_DB_WRITE_FAILED', fallbackMessage: 'Your API key could not be saved. Please try again.' }).message;
        await nextTick();
        cardRoot.value?.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView?.({ block: 'nearest' });
        cardRoot.value?.querySelector<HTMLInputElement>('input')?.focus();
    } finally {
        isSavingPaste.value = false;
    }
}

watch(visibleCardStyle, async () => {
    await nextTick();
    const active = document.activeElement;
    if (active instanceof HTMLElement && cardRoot.value?.contains(active)) {
        active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
});

onMounted(() => {
    if (!import.meta.client) return;
    previouslyFocusedEl.value = document.activeElement as HTMLElement | null;
    nextTick(() => {
        if (mobile.value) cardRoot.value?.focus({ preventScroll: true });
        else focusPrimaryCta();
    });
});

onBeforeUnmount(() => {
    previouslyFocusedEl.value?.focus?.();
    previouslyFocusedEl.value = null;
});
</script>

<style scoped>
.welcome-card {
    --welcome-link: var(--md-primary);
    --welcome-border: var(--md-border-color);
    --welcome-top: 0px;
    --welcome-height: 100%;
    --welcome-gutter: 32px;
    position: fixed;
    inset-inline: 0;
    top: calc(var(--welcome-top) + var(--welcome-height) / 2);
    translate: 0 -50%;
    margin-inline: auto;
    width: calc(100% - 32px);
    max-width: 444px;
    max-height: calc(var(--welcome-height) - 32px);
    border: var(--md-border-width) solid var(--welcome-border);
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    color: var(--md-on-surface);
    background: var(--md-surface);
    box-shadow: var(--app-elevation-high, none);
    font-family: var(--app-font-sans-current, var(--font-sans));
    font-weight: var(--app-font-weight-root, 400);
    isolation: isolate;
}

.welcome-card-dismiss {
    position: absolute;
    z-index: 2;
    top: 8px;
    right: 8px;
    color: var(--md-on-surface-variant);
}

.welcome-body {
    padding: 40px var(--welcome-gutter) 16px;
    scroll-padding-block: 12px;
}

.welcome-art {
    position: relative;
    display: flex;
    justify-content: center;
    align-items: center;
    width: calc(100% + var(--welcome-gutter) * 2);
    margin-inline: calc(-1 * var(--welcome-gutter));
    height: 116px;
    color: var(--md-primary);
    background: radial-gradient(ellipse at center, color-mix(in srgb, currentColor 10%, transparent), transparent 72%);
}

.welcome-art svg {
    position: absolute;
    width: 100%;
    max-width: 392px;
    height: auto;
    mask-image: linear-gradient(to right, transparent, black 20%, black 80%, transparent);
}

.welcome-mark {
    position: relative;
    display: grid;
    place-items: center;
    width: 64px;
    height: 64px;
    margin-inline: 24px;
    color: var(--md-on-surface);
    border: 1px solid color-mix(in srgb, var(--md-primary) 20%, var(--md-surface));
    border-radius: var(--md-border-radius-large, 18px);
    background: var(--md-surface);
    box-shadow: 0 4px 12px color-mix(in srgb, var(--md-primary) 12%, transparent);
}

.welcome-intro { text-align: center; }
.welcome-card-title {
    margin-top: 12px;
    font-family: var(--app-font-heading-current, var(--font-heading)) !important;
    font-weight: var(--font-weight-semibold, 600);
    letter-spacing: -0.025em;
    line-height: 1.22;
    font-size: 1.75rem;
}

.welcome-card-copy {
    margin-top: 8px;
    color: var(--md-on-surface-variant);
    font-size: 1rem;
    line-height: 1.5;
}
.welcome-card-problem { color: var(--md-error); }

.welcome-card-connect,
.welcome-card-key-toggle {
    min-height: 48px;
    height: auto;
    gap: 8px;
    justify-content: center;
    font-family: inherit;
    font-size: 1rem;
    white-space: normal;
}
.welcome-card-connect { margin-top: 26px; }
.welcome-card-key-toggle { margin-top: 12px; }

.welcome-support {
    display: flex;
    justify-content: center;
    border-top: var(--md-border-width-subtle, var(--md-border-width)) solid var(--welcome-border);
    padding-top: 8px;
    margin-top: 22px;
}
.welcome-card-learn-more {
    font-family: inherit;
    justify-content: center;
    color: var(--md-on-surface-variant);
    min-height: 40px;
    white-space: normal;
}
.welcome-card-key-details {
    padding: 8px 0;
    color: var(--md-on-surface-variant);
    font-size: 0.875rem;
    line-height: 1.5;
}
.welcome-card-manage-keys { color: var(--welcome-link); }
.welcome-card-dismiss:focus-visible,
.welcome-card-disclosure:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 2px);
}

@media (max-width: 767px), (pointer: coarse) {
    @layer base {
        .welcome-card[data-welcome-card] :deep(:is(button, input)) {
            min-height: calc(44px / var(--app-ui-zoom, 1)) !important;
        }
    }
    .welcome-card-dismiss {
        min-width: calc(44px / var(--app-ui-zoom, 1)) !important;
        padding: 0 !important;
        justify-content: center;
    }
    .welcome-body :deep(input) { font-size: 16px; }
}

@media (max-width: 767px) {
    .welcome-card[data-welcome-card] {
        --welcome-gutter: clamp(16px, 6vw, 32px);
        top: calc(var(--welcome-top) + var(--welcome-height));
        translate: 0 -100%;
        transform: translateY(var(--welcome-slide, var(--welcome-drag)));
        width: 100%;
        max-width: none !important;
        max-height: calc(var(--welcome-height) - env(safe-area-inset-top, 0px) - 12px);
        border-inline: 0;
        border-bottom: 0;
        border-bottom-left-radius: 0 !important;
        border-bottom-right-radius: 0 !important;
        padding-bottom: env(safe-area-inset-bottom, 0px);
    }
    .welcome-handle {
        display: grid;
        place-items: center;
        height: 36px;
        flex: none;
        cursor: grab;
        user-select: none;
    }
    .welcome-handle::after {
        content: '';
        width: 38px;
        height: 4px;
        border-radius: 99px;
        background: color-mix(in srgb, var(--md-on-surface-variant) 35%, transparent);
    }
    .welcome-body { padding-block: 8px 12px; }
    .welcome-art { height: 102px; }
    .welcome-card-title { font-size: 1.625rem; }
    @media (prefers-reduced-motion: no-preference) {
        .welcome-card {
            transition: transform 190ms cubic-bezier(.2, .75, .25, 1);
        }
    }
}
</style>
