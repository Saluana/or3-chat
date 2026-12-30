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
const discover = props.mode === 'server' && !props.server.inUse.value ? desktopBridge()?.localServers : undefined;
const local = ref<string[]>([]);
const looking = ref(false);
const unavailable = ref(false);
const chosen = ref<string>();
const iconMac = useIcon('glyph.laptop');
const iconNext = useIcon('ui.chevron.right');
const iconRefresh = useIcon('ui.refresh');
const localHeading = computed(() => {
    if (local.value.length) return 'On this Mac';
    if (looking.value) return 'Looking for OR3 on this Mac…';
    return unavailable.value ? 'Couldn’t check this Mac' : 'No OR3 server found on this Mac';
});
const manualProblem = computed(() => chosen.value ? '' : problem.value);
const secondary = computed(() => !!movedTo.value || (local.value.length > 0 && !address.value.trim()));

async function refreshLocal() {
    if (!discover || looking.value) return;
    if (chosen.value) {
        failed.value = undefined;
        chosen.value = undefined;
    }
    looking.value = true;
    unavailable.value = false;
    try {
        local.value = await discover();
    } catch {
        local.value = [];
        unavailable.value = true;
    } finally {
        looking.value = false;
    }
}

/** The title already says what most of these say. */
const why = computed(() => {
    const now = status.value?.problem;
    if (failed.value) return failed.value.problem === 'unreachable' && now === 'unreachable' ? 'It still doesn’t answer.' : problem.value;
    return status.value && now !== 'unreachable' && now !== 'sign_in' ? serverProblem(status.value) : '';
});

const field = ref<HTMLElement>();
const focusField = () => field.value?.querySelector('input')?.focus();
onMounted(() => {
    focusField();
    void refreshLocal();
});
const root = ref<HTMLElement>();
/** The button that was pressed turns into Cancel, and back. */
watch(doing, now => {
    if (now !== 'checking') void refocus(root.value, now ? '[data-cancel-sign-in]' : 'input, [data-sign-in], [data-try-server]');
});
async function signIn(to?: string, fromLocal = false) {
    chosen.value = fromLocal ? to : undefined;
    if (await props.server.signIn(to)) return void emit('done');
    if (props.mode !== 'server') return;
    await nextTick();
    focusField();
}
async function tryAgain() {
    // Signing in is what stopped, so that is what to try again.
    if (status.value?.problem === 'sign_in') return void signIn();
    if (await props.server.open()) emit('done');
}
</script>

<template>
    <div ref="root" class="desktop-server" :aria-busy="doing !== ''">
        <template v-if="doing === 'signing-in'">
            <p role="status" class="desktop-server__line">Continue in your browser to sign in.</p>
            <UButton color="neutral" variant="outline" size="touch" block data-cancel-sign-in @click="server.cancel()">Cancel</UButton>
        </template>

        <template v-else-if="mode === 'offline'">
            <p v-if="why" role="alert" class="desktop-server__line">{{ why }}</p>
            <UButton color="primary" size="touch" block data-try-server :loading="doing === 'checking'" :disabled="doing !== ''"
                @click="tryAgain">Try again</UButton>
            <UButton color="neutral" variant="outline" size="touch" block data-open-agents @click="emit('agents')">Open agents on this Mac</UButton>
        </template>

        <form v-else-if="mode === 'server'" class="desktop-server__form" novalidate @submit.prevent="signIn(address)">
            <section v-if="discover" class="desktop-server__local" aria-label="OR3 servers on this Mac">
                <div class="desktop-server__heading">
                    <span role="status" :class="local.length ? 'desktop-server__label' : 'desktop-server__hint'">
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
                <p v-if="chosen && problem" role="alert" class="desktop-server__error">{{ problem }}</p>
            </section>
            <label :for="id" class="desktop-server__label">{{ local.length ? 'Or enter a server address' : 'Server address' }}</label>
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
