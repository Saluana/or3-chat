<script setup lang="ts">
import { computed, ref, watch, watchEffect } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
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
    page, elsewhere, needsPairing, problem, busy, connecting, code, connectedOwner, challenge, usePin, pin, signup, invited, allowRegistration, pluginNotice, email, password, newPassword,
    connect, canCheckSharing, checkSharing, owner, unlock, canCreatePasskey, createPasskey, submit, end, forget, creating, returning, inviteRecovery, switchInvitationMode,
} = useRemoteGate(props.fragment, props.ready, props.cleanup);
const hostname = location.host;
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
const pose = computed(() => {
    if (problem.value) return;
    if (page.value === 'private') return 'private';
    if (opening.value && connectedOwner.value && !slow.value) return 'paired';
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
    <dialog ref="dialog" aria-label="OR3 remote access" @cancel.prevent>
        <span v-if="quiet" class="or3-boot-progress" role="progressbar" aria-label="Loading workspace" />
        <PlainCard v-else-if="page !== 'workspace' || opening" :busy="busy" :pose="pose">
            <h1 v-if="page === 'unavailable'">Connection unavailable</h1>
            <h1 v-else-if="page === 'private'">Private workspace</h1>
            <h1 v-else-if="page === 'waitingForPair'">Pair this browser</h1>
            <h1 v-else-if="page === 'pair'">Check this code on your Mac</h1>
            <h1 v-else-if="page === 'unlock' && challenge">{{ challenge.lock.state === 'setup' ? 'Protect this device' : 'Unlock your workspace' }}</h1>
            <h1 v-else-if="page === 'member'">{{ returning ? 'Restore access' : creating ? 'Create your account' : 'Sign in' }}</h1>
            <p v-if="problem" role="alert">{{ problem }}</p>
            <template v-if="page === 'private'">
                <p v-if="!problem">Use the OR3 account connected to this Mac.</p>
                <button :disabled="busy" @click="owner">Sign in with OR3
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                        <path d="M4 12h16m-7-7 7 7-7 7" />
                    </svg>
                </button>
                <button v-if="canCheckSharing" class="secondary" data-check-sharing :disabled="busy || connecting"
                    :aria-busy="connecting" @click="checkSharing">Check for member access</button>
            </template>
            <template v-else-if="page === 'waitingForPair'">
                <p>On your Mac, open OR3 Settings → Server and backups → Remote access and choose <strong>Pair a device</strong>.</p>
                <p role="status">Waiting for your Mac… A code will appear here automatically.</p>
                <button class="secondary" @click="end">Cancel</button>
            </template>
            <template v-else-if="page === 'pair'">
                <strong class="pair-code">{{ code }}</strong>
                <p>Choose Allow on your Mac only if both codes match.</p>
                <button class="secondary" @click="end">Cancel</button>
            </template>
            <form v-else-if="page === 'unlock' && challenge" @submit.prevent="unlock">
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
                    <p>Only continue if you trust the Mac hosting this workspace. It processes your chats and API keys.</p>
                    <p v-if="pluginNotice">The Mac owner’s trusted plugins may run when you sign in. They can read your chats and act on your behalf.</p>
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
                <button v-if="!needsPairing" :disabled="connecting" :aria-busy="connecting" @click="connect()">{{ connecting ? 'Checking…' : 'Try again' }}</button>
                <button v-if="needsPairing" @click="forget">Forget this device</button>
                <button v-else-if="!elsewhere" class="secondary" @click="end">Sign out</button>
            </template>
            <p v-else-if="page === 'connecting'" role="status">Connecting to the Mac…</p>
            <template v-else-if="opening">
                <template v-if="pose === 'paired'">
                    <h1>Device connected</h1>
                    <p v-if="connectedOwner?.email" class="access-account">{{ connectedOwner.email }}</p>
                    <span class="font-medium">{{ hostname }}</span>
                </template>
                <p role="status">{{ slow ? 'Your workspace is taking longer than expected.' : 'Opening your workspace…' }}</p>
                <button v-if="slow" @click="reloadWorkspace">Reload workspace</button>
            </template>
        </PlainCard>
    </dialog>
</template>

<style scoped>
dialog {
    margin: 0;
    padding: 0;
    border: 0;
    width: 100%;
    max-width: none;
    height: 100dvh;
    max-height: none;
    overflow: auto;
    overscroll-behavior: contain;
    color: var(--md-on-surface, CanvasText);
    background: var(--md-surface, Canvas);
}
dialog::backdrop { background: var(--md-surface, Canvas); }
dialog:focus { outline: none; }
form { display: flex; flex-direction: column; gap: 1rem; }
.pair-code { font-size: 2rem; font-weight: 600; letter-spacing: .12em; font-variant-numeric: tabular-nums; }
label { font-weight: 500; margin-bottom: -.625rem; }
input, button {
    width: 100%;
    min-width: 0;
    border-radius: var(--md-border-radius);
    padding: .625rem 1rem;
    min-height: 3rem;
    font: inherit;
}
input {
    background: var(--md-surface);
    color: var(--md-on-surface);
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
}
button {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: .5rem;
    background: var(--md-primary);
    color: var(--md-on-primary);
    font-weight: 500;
    cursor: pointer;
}
button:hover:not(:disabled) { background: var(--md-primary-hover, var(--md-primary)); }
button.secondary { background: transparent; color: inherit; margin-block: -.5rem; min-height: 2.75rem; }
button.secondary:hover:not(:disabled) { background: var(--md-surface-hover); }
button:disabled { opacity: .55; cursor: not-allowed; }
:is(button, input):focus-visible { outline: 2px solid var(--md-primary); outline-offset: 3px; }
</style>
