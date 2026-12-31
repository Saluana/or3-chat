<script setup lang="ts">
/**
 * Signing in, using your own server, and a server that can't be reached. One question and one main button
 * at a time. The Mac app opens the browser and shows the workspace, so nothing here ever sees a password.
 */
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { refocus } from '~/components/agents/link/refocus';
import { useIcon } from '~/composables/useIcon';
import { desktopBridge } from './shell';
import { hostOf, serverProblem, USUAL_ORIGIN, type Server } from './useServer';

const props = defineProps<{ server: Server; mode: 'sign-in' | 'server' | 'offline' }>();
const emit = defineEmits<{ without: []; own: []; agents: []; done: [] }>();

const id = useId();
const address = ref('');
const { doing, failed, problem, host, usual, status } = props.server;
const movedTo = computed(() => failed.value?.problem === 'moved' ? failed.value.movedTo : undefined);
const bridge = props.mode === 'server' ? desktopBridge() : undefined;
const discover = bridge?.localServers;
const pausesRemote = ref(false);
const currentOrigin = computed(() => status.value?.inUse ? status.value.origin : undefined);
const managed = ref<'absent' | 'stopped' | 'running' | 'unavailable'>('unavailable');
const canStart = computed(() => !status.value?.managedLocal && managed.value !== 'unavailable');
const localAction = computed(() => managed.value === 'absent' ? 'Create local server'
    : managed.value === 'running' ? 'Open local server' : 'Start local server');
const startingHere = ref(false);
const local = ref<string[]>([]);
const looking = ref(false);
const unavailable = ref(false);
const chosen = ref<string>();
const iconMac = useIcon('glyph.laptop');
const iconNext = useIcon('ui.chevron.right');
const iconRefresh = useIcon('ui.refresh');
const iconPlus = useIcon('ui.plus');
const localHeading = computed(() => {
    if (local.value.length || canStart.value) return 'On this Mac';
    if (looking.value) return 'Looking for OR3 on this Mac…';
    if (unavailable.value) return 'Couldn’t check this Mac';
    return status.value?.managedLocal || currentOrigin.value?.startsWith('http://127.0.0.1:')
        ? 'No other OR3 server found on this Mac' : 'No OR3 server found on this Mac';
});
const manualProblem = computed(() => chosen.value || startingHere.value ? '' : problem.value);
const hasLocal = computed(() => local.value.length > 0 || canStart.value);
const secondary = computed(() => !!movedTo.value || (hasLocal.value && !address.value.trim()));
const primaryLocal = computed(() => secondary.value && !local.value.length && !movedTo.value);
const startupProblem = computed(() => failed.value?.problem === 'sign_in'
    ? 'Couldn’t sign in to your local server. Try again.'
    : 'Couldn’t start the local server. Check Keychain access and make sure another copy of OR3 isn’t running.');

async function readLocal() {
    if (status.value?.managedLocal || !bridge?.startLocalServer || !bridge.localServer) return;
    managed.value = await bridge.localServer().catch(() => 'unavailable' as const);
}

async function refreshLocal() {
    if (!discover || looking.value) return;
    if (chosen.value || startingHere.value) {
        failed.value = undefined;
        chosen.value = undefined;
        startingHere.value = false;
    }
    looking.value = true;
    unavailable.value = false;
    const state = readLocal();
    try {
        local.value = (await discover()).filter(origin => origin !== currentOrigin.value);
    } catch {
        local.value = [];
        unavailable.value = true;
    } finally {
        await state;
        looking.value = false;
    }
}

/** The title already says what most of these say. */
const why = computed(() => {
    const now = status.value?.problem;
    if (startingHere.value && problem.value) return startupProblem.value;
    if (failed.value) return failed.value.problem === 'unreachable' && now === 'unreachable' ? 'It still doesn’t answer.' : problem.value;
    return status.value && now !== 'unreachable' && now !== 'sign_in' ? serverProblem(status.value) : '';
});

const field = ref<HTMLElement>();
const focusField = () => field.value?.querySelector('input')?.focus();
onMounted(() => {
    focusField();
    if (status.value?.managedLocal && bridge?.remoteAccess) {
        void bridge.remoteAccess('status').then(result => { pausesRemote.value = result.mode !== 'off'; }).catch(() => {});
    }
    void refreshLocal();
});
const root = ref<HTMLElement>();
/** The button that was pressed turns into Cancel, and back. */
watch(doing, now => {
    if (now === 'checking') return;
    const back = startingHere.value && canStart.value ? '[data-start-local-server]' : 'input, [data-sign-in], [data-try-server]';
    void refocus(root.value, now ? '[data-cancel-sign-in]' : back);
});
async function startLocal() {
    startingHere.value = true;
    chosen.value = undefined;
    if (await props.server.startLocal()) emit('done');
    else await readLocal();
}
async function signIn(to?: string, fromLocal = false) {
    startingHere.value = false;
    chosen.value = fromLocal ? to : undefined;
    if (await props.server.signIn(to)) return void emit('done');
    if (props.mode !== 'server') return;
    await nextTick();
    focusField();
}
async function tryAgain() {
    if (status.value?.managedLocal) return void startLocal();
    // Signing in is what stopped, so that is what to try again.
    if (status.value?.problem === 'sign_in') return void signIn();
    if (await props.server.open()) emit('done');
}
</script>

<template>
    <div ref="root" class="desktop-server" :aria-busy="doing !== ''">
        <template v-if="doing === 'signing-in' || doing === 'starting'">
            <p role="status" class="desktop-server__line">{{ doing === 'starting' ? 'Starting your local server…' : 'Continue in your browser to sign in.' }}</p>
            <UButton color="neutral" variant="outline" size="touch" block data-cancel-sign-in @click="server.cancel()">Cancel</UButton>
        </template>

        <template v-else-if="mode === 'offline'">
            <p v-if="why" role="alert" class="desktop-server__line">{{ why }}</p>
            <UButton color="primary" size="touch" block data-try-server :loading="doing === 'checking'" :disabled="doing !== ''"
                @click="tryAgain">{{ status?.localStopped ? 'Start local server' : 'Try again' }}</UButton>
            <UButton color="neutral" variant="outline" size="touch" block data-open-agents @click="emit('agents')">Open agents on this Mac</UButton>
        </template>

        <form v-else-if="mode === 'server'" class="desktop-server__form" novalidate @submit.prevent="signIn(address)">
            <p v-if="pausesRemote" class="desktop-server__hint">Switching pauses remote access until you return to this Mac’s server.</p>
            <section v-if="discover" class="desktop-server__local" aria-label="OR3 servers on this Mac">
                <div class="desktop-server__heading">
                    <span role="status" :class="hasLocal ? 'desktop-server__label' : 'desktop-server__hint'">
                        {{ localHeading }}
                    </span>
                    <UButton type="button" color="neutral" variant="ghost" size="sm" square :icon="iconRefresh"
                        aria-label="Refresh local servers" title="Refresh local servers" data-refresh-local
                        :loading="looking" :disabled="looking || doing !== ''" @click="refreshLocal" />
                </div>
                <UButton v-for="origin in local" :key="origin" type="button" color="neutral" variant="outline" size="touch"
                    :icon="iconMac" :trailing-icon="iconNext" data-local-server :disabled="doing !== ''"
                    :loading="chosen === origin && doing === 'checking'" @click="signIn(origin, true)">
                    <span class="flex-1 ps-2 text-start">{{ hostOf(origin) }}</span>
                </UButton>
                <UButton v-if="canStart" type="button" size="touch" block data-start-local-server
                    :color="primaryLocal ? 'primary' : 'neutral'"
                    :variant="primaryLocal ? 'solid' : 'outline'"
                    :icon="managed === 'absent' ? iconPlus : iconMac" :disabled="doing !== ''" @click="startLocal">
                    <span class="ps-2">{{ localAction }}</span>
                </UButton>
                <p v-if="startingHere && problem" role="alert" class="desktop-server__error">
                    {{ startupProblem }}
                </p>
                <p v-if="chosen && problem" role="alert" class="desktop-server__error">{{ problem }}</p>
            </section>
            <label :for="id" class="desktop-server__label">{{ hasLocal ? 'Or enter a server address' : 'Server address' }}</label>
            <div ref="field">
                <UInput :id="id" v-model="address" size="lg" class="w-full" placeholder="chat.example.com" type="url" inputmode="url"
                    autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="doing !== ''"
                    :aria-invalid="manualProblem ? true : undefined" :aria-describedby="manualProblem ? `${id}-problem` : undefined" />
            </div>
            <p v-if="manualProblem" :id="`${id}-problem`" role="alert" class="desktop-server__error">{{ manualProblem }}</p>
            <UButton v-if="movedTo" color="primary" size="touch" block data-use-moved @click="signIn(movedTo)">Use {{ hostOf(movedTo) }}</UButton>
            <UButton type="submit" size="touch" block data-continue :color="secondary ? 'neutral' : 'primary'"
                :variant="secondary ? 'outline' : 'solid'" :loading="!chosen && doing === 'checking'" :disabled="doing !== '' || !address.trim()">Continue</UButton>
            <div class="desktop-server__ways">
                <slot />
                <UButton v-if="!usual" color="neutral" variant="link" size="sm" data-usual-server :disabled="doing !== ''"
                    @click="signIn(USUAL_ORIGIN)">Use {{ hostOf(USUAL_ORIGIN) }}</UButton>
            </div>
        </form>

        <template v-else>
            <p v-if="problem" role="alert" class="desktop-server__error">{{ problem }}</p>
            <UButton color="primary" size="touch" block data-sign-in :loading="doing === 'checking'" :disabled="doing !== ''"
                @click="signIn()">Sign in to {{ usual ? 'OR3' : host }}</UButton>
            <UButton color="neutral" variant="outline" size="touch" block data-without-account :disabled="doing !== ''"
                @click="emit('without')">Use without an account</UButton>
            <UButton color="neutral" variant="link" size="sm" data-own-server :disabled="doing !== ''" @click="emit('own')">Use your own server</UButton>
        </template>
    </div>
</template>

<style scoped>
.desktop-server, .desktop-server__form { display: flex; flex-direction: column; gap: 0.75rem; width: 100%; }
.desktop-server { align-items: center; }
.desktop-server p { margin: 0; }
.desktop-server__line { font-size: 1rem; line-height: 1.5; text-align: center; text-wrap: balance; }
.desktop-server__ways { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0.25rem 1rem; }
.desktop-server__label { font-size: 0.9375rem; font-weight: 500; }
.desktop-server__local { display: flex; flex-direction: column; gap: 0.5rem; margin-bottom: 0.25rem; }
.desktop-server__heading { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
.desktop-server__hint { font-size: 0.875rem; color: var(--md-on-surface-variant); }
.desktop-server__error { font-size: 0.875rem; line-height: 1.45; color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); overflow-wrap: anywhere; }
</style>
