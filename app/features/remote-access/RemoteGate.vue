<script setup lang="ts">
import { computed, ref, watch, watchEffect } from 'vue';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import type { takeFragment } from './directory';
import { useRemoteGate } from './useRemoteGate';

const props = defineProps<{
    fragment: ReturnType<typeof takeFragment>;
    ready: (session: SessionPayload) => void;
    cleanup: () => Promise<void>;
    workspaceReady: () => boolean;
}>();
const {
    page, elsewhere, needsPairing, problem, busy, connecting, code, challenge, usePin, pin, signup, invited, allowRegistration, email, password, newPassword,
    connect, canCheckSharing, checkSharing, owner, unlock, canCreatePasskey, createPasskey, submit, end, forget, creating, returning, inviteRecovery, switchInvitationMode,
} = useRemoteGate(props.fragment, props.ready, props.cleanup);
const dialog = ref<HTMLDialogElement>();
const pinInput = ref<HTMLInputElement>();
const opening = computed(() => page.value === 'workspace' && !props.workspaceReady());
// Keep a single, opaque gate throughout the handshake and first render.
// Fast reloads need no dialog copy. Never delay an unlock prompt or error.
const waiting = computed(() => !problem.value && (page.value === 'connecting' || opening.value));
const showDetails = ref(false);
watch(waiting, (pending, _, cleanup) => {
    showDetails.value = false;
    if (!pending) return;
    const timer = setTimeout(() => { showDetails.value = true; }, 4000);
    cleanup(() => clearTimeout(timer));
}, { immediate: true });
const quiet = computed(() => waiting.value && !showDetails.value);
const slow = ref(false);
watch(opening, (waiting, _, cleanup) => {
    slow.value = false;
    if (!waiting) return;
    const timer = setTimeout(() => { slow.value = true; }, 12_000);
    cleanup(() => clearTimeout(timer));
});
function reloadWorkspace() { location.reload(); }
watch(pinInput, input => input?.focus(), { flush: 'post' });
watchEffect(() => {
    if (page.value === 'workspace' && !opening.value) dialog.value?.close();
    else if (dialog.value && !dialog.value.open) dialog.value.showModal();
}, { flush: 'sync' });
</script>

<template>
    <!-- Mounted independently so no workspace, background sync or account store starts until verified. -->
    <dialog ref="dialog" :class="{ quiet }" aria-label="OR3 remote access" @cancel.prevent>
        <span v-if="quiet" class="or3-boot-progress" role="progressbar" aria-label="Loading workspace" />
        <section v-else :aria-busy="busy">
            <p class="identity">OR3 Chat</p>
            <p v-if="problem" role="alert">{{ problem }}</p>
            <template v-if="page === 'private'">
                <h1>Private workspace</h1>
                <p v-if="!problem">Use the OR3 account connected to this Mac.</p>
                <button :disabled="busy" @click="owner">Sign in with OR3</button>
                <button v-if="canCheckSharing" class="secondary" data-check-sharing :disabled="busy || connecting"
                    :aria-busy="connecting" @click="checkSharing">Check for member access</button>
            </template>
            <template v-else-if="page === 'pair'">
                <h1>Check this code on your Mac</h1>
                <strong class="text-3xl tracking-widest tabular-nums">{{ code }}</strong>
                <p>Choose Allow on your Mac only if both codes match.</p>
                <button class="secondary" @click="end">Cancel</button>
            </template>
            <form v-else-if="page === 'unlock' && challenge" @submit.prevent="unlock">
                <h1>{{ challenge.lock.state === 'setup' ? 'Protect this device' : 'Unlock your workspace' }}</h1>
                <template v-if="usePin">
                    <label for="pin">{{ challenge.lock.state === 'setup' ? 'Choose a six-digit PIN' : 'Enter your six-digit PIN' }}</label>
                    <input id="pin" ref="pinInput" v-model="pin" type="password" inputmode="numeric" autocomplete="off" required pattern="[0-9]{6}" maxlength="6" />
                    <button :disabled="busy || pin.length !== 6">{{ challenge.lock.state === 'setup' ? 'Save PIN' : 'Unlock' }}</button>
                    <button v-if="canCreatePasskey" class="secondary" type="button" :disabled="busy" @click="createPasskey">Create passkey</button>
                </template>
                <template v-else>
                    <button :disabled="busy">{{ challenge.lock.state === 'setup' ? 'Create passkey' : 'Unlock with passkey' }}</button>
                    <button v-if="challenge.lock.state === 'setup'" class="secondary" type="button" :disabled="busy" @click="usePin = true">Use a PIN instead</button>
                </template>
                <button type="button" class="secondary" @click="forget">Forget this device</button>
            </form>
            <template v-else-if="page === 'member'">
                <form @submit.prevent="submit">
                    <h1>{{ returning ? 'Restore access' : creating ? 'Create your account' : 'Sign in' }}</h1>
                    <p>Only continue if you trust the Mac hosting this workspace. It processes your chats and API keys.</p>
                    <label for="email">Email</label>
                    <input id="email" v-model="email" :readonly="invited || busy" required type="email" autocomplete="username" />
                    <label for="password">{{ returning ? 'Previous password' : 'Password' }}</label>
                    <input id="password" v-model="password" :readonly="busy" required type="password" :autocomplete="creating ? 'new-password' : 'current-password'" />
                    <template v-if="returning">
                        <label for="new-password">New password (at least 8 characters)</label>
                        <input id="new-password" v-model="newPassword" :readonly="busy" required minlength="8" type="password" autocomplete="new-password" />
                    </template>
                    <button :disabled="busy">{{ returning ? 'Change password and sign in' : creating ? 'Create account' : 'Sign in' }}</button>
                    <button v-if="inviteRecovery" class="secondary" type="button" :disabled="busy" @click="switchInvitationMode">
                        {{ inviteRecovery === 'signin' ? 'Use invitation' : 'Sign in instead' }}
                    </button>
                    <button v-else-if="allowRegistration && !invited" class="secondary" type="button" :disabled="busy" @click="signup = !signup; password = ''; problem = ''">
                        {{ signup ? 'Sign in instead' : 'Create account' }}
                    </button>
                </form>
                <button v-if="!invited" class="secondary" :disabled="busy" @click="owner">Connect as owner</button>
            </template>
            <template v-else-if="page === 'unavailable'">
                <button :disabled="connecting" :aria-busy="connecting" @click="connect">Try again</button>
                <button v-if="needsPairing" class="secondary" @click="forget">Forget this device</button>
                <button v-else-if="!elsewhere" class="secondary" @click="end">Sign out</button>
            </template>
            <p v-else-if="page === 'connecting'" role="status">Connecting to the Mac…</p>
            <template v-else-if="opening">
                <p role="status">{{ slow ? 'Your workspace is taking longer than expected.' : 'Opening your workspace…' }}</p>
                <button v-if="slow" @click="reloadWorkspace">Reload workspace</button>
            </template>
        </section>
    </dialog>
</template>

<style scoped>
dialog {
    margin: auto;
    width: min(24rem, calc(100vw - 2rem));
    background: var(--md-surface-container-low, Canvas);
    color: var(--md-on-surface, CanvasText);
    border: 1px solid var(--md-outline-variant, GrayText);
    border-radius: var(--md-border-radius, 16px);
    padding: 1.5rem;
    font-size: 0.9375rem;
}
dialog::backdrop { background: var(--md-surface, Canvas); }
dialog.quiet {
    background: transparent;
    border: 0;
    box-shadow: none;
    padding: 0;
    overflow: visible;
}
dialog:focus { outline: none; }
section, form { display: grid; gap: 0.875rem; }
h1 { font-family: inherit !important; font-size: 1.25rem; font-weight: 600; line-height: 1.3; }
.identity { font-weight: 600; color: var(--md-primary); }
p { color: var(--md-on-surface-variant); }
input, button {
    min-width: 0;
    width: 100%;
    border-radius: var(--md-border-radius, 10px);
    padding: 0.7rem 0.875rem;
    line-height: 1.4;
}
input { background: var(--md-surface); border: 1px solid var(--md-outline-variant, GrayText); margin-top: -0.5rem; }
button { background: var(--md-primary, Highlight); color: var(--md-on-primary, HighlightText); font-weight: 500; cursor: pointer; }
button.secondary { background: transparent; color: inherit; }
button:disabled { opacity: 0.55; cursor: wait; }
</style>
