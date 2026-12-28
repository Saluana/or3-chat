<script setup lang="ts">
/**
 * Signing in, using your own server, and a server that can't be reached. One question and one main button
 * at a time. The Mac app opens the browser and shows the workspace, so nothing here ever sees a password.
 */
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { refocus } from '~/components/agents/link/refocus';
import { hostOf, serverProblem, USUAL_ORIGIN, type Server } from './useServer';

const props = defineProps<{ server: Server; mode: 'sign-in' | 'server' | 'offline' }>();
const emit = defineEmits<{ without: []; own: []; agents: []; done: [] }>();

const id = useId();
const address = ref('');
const { doing, failed, problem, host, usual, status } = props.server;
const movedTo = computed(() => failed.value?.problem === 'moved' ? failed.value.movedTo : undefined);

/** The title already says what most of these say. */
const why = computed(() => {
    const now = status.value?.problem;
    if (failed.value) return failed.value.problem === 'unreachable' && now === 'unreachable' ? 'It still doesn’t answer.' : problem.value;
    return status.value && now !== 'unreachable' && now !== 'sign_in' ? serverProblem(status.value) : '';
});

const field = ref<HTMLElement>();
const focusField = () => field.value?.querySelector('input')?.focus();
onMounted(focusField);
const root = ref<HTMLElement>();
/** The button that was pressed turns into Cancel, and back. */
watch(doing, now => {
    if (now !== 'checking') void refocus(root.value, now ? '[data-cancel-sign-in]' : 'input, [data-sign-in], [data-try-server]');
});
async function signIn(to?: string) {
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
            <label :for="id" class="desktop-server__label">Server address</label>
            <div ref="field">
                <UInput :id="id" v-model="address" size="lg" class="w-full" placeholder="chat.example.com" type="url" inputmode="url"
                    autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="doing !== ''"
                    :aria-invalid="problem ? true : undefined" :aria-describedby="problem ? `${id}-problem` : undefined" />
            </div>
            <p v-if="problem" :id="`${id}-problem`" role="alert" class="desktop-server__error">{{ problem }}</p>
            <UButton v-if="movedTo" color="primary" size="touch" block data-use-moved @click="signIn(movedTo)">Use {{ hostOf(movedTo) }}</UButton>
            <UButton type="submit" size="touch" block data-continue :color="movedTo ? 'neutral' : 'primary'"
                :variant="movedTo ? 'outline' : 'solid'" :loading="doing === 'checking'" :disabled="doing !== '' || !address.trim()">Continue</UButton>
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
.desktop-server__error { font-size: 0.875rem; line-height: 1.45; color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); overflow-wrap: anywhere; }
</style>
