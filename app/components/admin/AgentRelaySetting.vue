<script setup lang="ts">
/** The relay for agents used from other devices, below the Agents switch. Optional, and nothing else needs it. */
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import { useRequestURL } from '#imports';
import AgentCommand from '~/components/agents/AgentCommand.vue';
import { useIcon } from '~/composables/useIcon';
import { checkRelay, type RelayCheck } from '~/utils/admin/relay-check';
import { downloadRelayFolder, RELAY_COMMAND } from '~/utils/admin/relay-folder';
import type { AgentRelayView } from '~~/shared/agents/types';

const ids = useId();
const iconOk = useIcon('ui.check');
const iconBad = useIcon('ui.warning');
const site = useRequestURL();
const relay = ref<AgentRelayView>();
/** What is open below the one line: the address form, or the steps for the relay being set up. */
const step = ref<'closed' | 'address' | 'steps'>('closed');
const busy = ref<'' | 'load' | 'prepare' | 'check' | 'change'>('load');
const error = ref('');
const address = ref('');
const contact = ref('');
const reach = ref<'looking' | 'yes' | 'no'>('looking');
const failed = ref<Extract<RelayCheck, { ok: false }>['reason'] | ''>('');
const confirmingOff = ref(false);

const host = (url?: string) => {
    try {
        return new URL(url!).host;
    } catch {
        return url === 'development' ? 'iroh’s free relays, for trying things out only' : '';
    }
};
/** What to put back in the form. A relay on this computer is http, which a bare name would lose. */
const typed = (url = '') => url.startsWith('http:') ? url : host(url);
const next = computed(() => relay.value?.draft);
const nextHost = computed(() => host(next.value?.url ?? relay.value?.url));

/** After a reload for the browser's own rules, the check goes on by itself. Once. */
const AGAIN_KEY = 'or3:admin:relay-check';
function takeAgain() {
    try {
        const again = sessionStorage.getItem(AGAIN_KEY) === '1';
        sessionStorage.removeItem(AGAIN_KEY);
        return again;
    } catch {
        return false;
    }
}

const say = (failure: unknown, otherwise: string) => {
    const { statusCode, statusMessage } = (failure ?? {}) as { statusCode?: number; statusMessage?: string };
    return statusCode && statusCode < 500 && statusCode !== 401 && statusCode !== 403 && statusMessage ? statusMessage : otherwise;
};
const post = <T,>(body: Record<string, unknown>) => $fetch<T>('/api/admin/agents-relay', {
    method: 'POST', headers: { 'x-or3-admin-intent': 'admin' }, body,
});
async function look() {
    const url = relay.value?.url;
    if (!url?.includes('://')) return;
    reach.value = 'looking';
    // Something answering there isn't enough: the relay has to let devices in, and for that it asks OR3.
    const { ok } = await checkRelay({ active: true }).catch(() => ({ ok: false }));
    if (relay.value?.url === url) reach.value = ok ? 'yes' : 'no';
}
async function load() {
    busy.value = 'load';
    error.value = '';
    try {
        relay.value = await $fetch<AgentRelayView>('/api/admin/agents-relay');
    } catch {
        error.value = 'Couldn’t load the relay setting.';
    }
    busy.value = '';
    void look();
    const again = takeAgain();
    if (again && relay.value) {
        step.value = 'steps';
        await check(true);
    }
}
onMounted(load);

function edit() {
    address.value = typed(next.value?.url);
    contact.value = next.value?.contact ?? relay.value?.active?.contact ?? '';
    error.value = '';
    step.value = 'address';
    void nextTick(() => document.getElementById(`${ids}-address`)?.focus());
}
/** Every folder has a new secret, because OR3 doesn't keep it. */
async function prepare() {
    busy.value = 'prepare';
    error.value = '';
    failed.value = '';
    try {
        const { secret, relay: saved } = await post<{ secret: string; relay: AgentRelayView }>({
            action: 'prepare', address: address.value, contact: contact.value.trim(),
        });
        relay.value = saved;
        step.value = 'steps';
        await downloadRelayFolder({ url: saved.draft!.url, contact: saved.draft!.contact, or3: site.origin, secret });
    } catch (failure) {
        error.value = say(failure, 'Couldn’t make the folder. Try again.');
    } finally {
        busy.value = '';
    }
}
function newFolder() {
    address.value = typed(next.value?.url);
    contact.value = next.value?.contact ?? '';
    void prepare();
}

async function check(reloaded = false) {
    busy.value = 'check';
    error.value = '';
    failed.value = '';
    try {
        const result = await checkRelay();
        if (result.ok) {
            relay.value = result.relay;
            step.value = 'closed';
            reach.value = 'yes';
        } else if (result.reason === 'blocked' && !reloaded) {
            // This page was opened before the address was known, so its rules don't allow it yet.
            sessionStorage.setItem(AGAIN_KEY, '1');
            window.location.reload();
            return;
        } else failed.value = result.reason;
    } catch (failure) {
        error.value = say(failure, 'Couldn’t check. Try again.');
    }
    busy.value = '';
}
const problem = computed(() => {
    switch (failed.value) {
        case 'name': return `${nextHost.value} doesn’t lead anywhere yet. Point that name at your relay’s server, wait a few minutes, then check again.`;
        case 'silent': return `${nextHost.value} doesn’t answer securely yet. Check that the command is running there and that ports 80 and 443 are open. Its first certificate can take a minute.`;
        case 'secret': return 'The relay is running an older folder. Copy the newest one to that server and run the command again.';
        case 'no_way_back': return `The relay works, but can’t reach OR3 at ${site.host}. Check that this address opens from that server too.`;
        case 'late': return 'That took too long. Check again.';
        case 'blocked': return 'This site’s web server doesn’t let the browser reach the relay. Add this to connect-src in its Content-Security-Policy, then check again.';
        default: return '';
    }
});
const allow = computed(() => failed.value === 'blocked' ? `https://${nextHost.value} wss://${nextHost.value}` : '');

async function change(action: 'off' | 'cancel') {
    busy.value = 'change';
    error.value = '';
    try {
        relay.value = (await post<{ relay: AgentRelayView }>({ action })).relay;
        step.value = 'closed';
        failed.value = '';
        confirmingOff.value = false;
    } catch (failure) {
        error.value = say(failure, 'Couldn’t change that. Try again.');
    }
    busy.value = '';
}
</script>

<template>
    <div class="flex flex-col gap-3 rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] px-5 py-4"
        data-agent-relay-setting :data-step="step">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <div class="min-w-0 flex-1">
                <p class="text-sm font-medium">Agents from other devices</p>
                <!-- Two lines, as the finished row has, so nothing below it moves. -->
                <div v-if="!relay" class="or3-loading-delay min-h-11" :role="busy === 'load' ? 'status' : undefined">
                    <span v-if="busy === 'load'" class="sr-only">Loading…</span>
                </div>
                <template v-else-if="relay.url">
                    <p class="mt-1 text-sm break-words text-(--md-on-surface-variant)">Through {{ host(relay.url) }}</p>
                    <p v-if="relay.url.includes('://')" role="status" class="relay-state mt-1 text-sm" :data-reach="reach">
                        <template v-if="reach === 'looking'">Checking…</template>
                        <template v-else-if="reach === 'yes'"><UIcon :name="iconOk" class="size-4" aria-hidden="true" /> Working</template>
                        <template v-else><UIcon :name="iconBad" class="size-4" aria-hidden="true" /> The relay isn’t working. Linked devices can’t connect. Nobody has to link again.</template>
                    </p>
                    <p v-if="relay.source === 'settings'" class="mt-1 text-sm text-(--md-on-surface-variant)">Set by your server’s settings.</p>
                </template>
                <p v-else class="mt-1 text-sm leading-relaxed text-(--md-on-surface-variant)">
                    Set up a relay to use agents from other devices. It needs a small server of its own.
                    The OR3 app for Mac works without one.
                </p>
            </div>
            <div v-if="relay && relay.source !== 'settings' && step === 'closed'" class="flex flex-wrap gap-2">
                <template v-if="confirmingOff">
                    <UButton color="error" variant="soft" data-confirm-off :loading="busy === 'change'" @click="change('off')">Turn off</UButton>
                    <UButton color="neutral" variant="ghost" @click="confirmingOff = false">Keep</UButton>
                </template>
                <template v-else-if="relay.active">
                    <UButton v-if="reach === 'no'" color="neutral" variant="soft" @click="look">Try again</UButton>
                    <UButton color="neutral" variant="soft" data-change @click="edit">Change</UButton>
                    <UButton color="neutral" variant="ghost" data-off @click="confirmingOff = true">Turn off</UButton>
                </template>
                <UButton v-else-if="relay.draft" color="neutral" variant="soft" data-continue @click="step = 'steps'">Continue</UButton>
                <UButton v-else color="neutral" variant="soft" data-set-up @click="edit">Set up</UButton>
            </div>
        </div>
        <p v-if="confirmingOff" class="text-sm">Turn it off? Linked devices stay linked, but can’t connect until it’s back on.</p>

        <form v-if="step === 'address'" class="relay-panel" @submit.prevent="prepare">
            <div class="relay-field">
                <label :for="`${ids}-address`" class="text-sm font-medium">Relay address</label>
                <p :id="`${ids}-address-help`" class="text-sm text-(--md-on-surface-variant)">A name that points to a Linux server used for nothing else.</p>
                <UInput :id="`${ids}-address`" v-model="address" placeholder="relay.example.com" autocomplete="off" autocapitalize="off"
                    spellcheck="false" required class="w-full max-w-sm" :aria-describedby="`${ids}-address-help`" />
            </div>
            <div class="relay-field">
                <label :for="`${ids}-contact`" class="text-sm font-medium">Your email</label>
                <p :id="`${ids}-contact-help`" class="text-sm text-(--md-on-surface-variant)">For Let’s Encrypt, which gives the relay its certificate.</p>
                <UInput :id="`${ids}-contact`" v-model="contact" type="email" autocomplete="email" required class="w-full max-w-sm"
                    :aria-describedby="`${ids}-contact-help`" />
            </div>
            <div class="flex flex-wrap gap-2">
                <UButton type="submit" data-download :loading="busy === 'prepare'">Download the relay</UButton>
                <UButton color="neutral" variant="ghost" @click="step = 'closed'">Cancel</UButton>
            </div>
        </form>

        <div v-else-if="step === 'steps'" class="relay-panel">
            <ol class="relay-steps text-sm">
                <li>Copy the <strong>or3-relay</strong> folder you downloaded to the server at {{ nextHost }}.</li>
                <li>
                    In that folder, run
                    <AgentCommand :command="RELAY_COMMAND" class="mt-1.5 max-w-sm" />
                </li>
                <li>Check it here. That turns it on.</li>
            </ol>
            <div v-if="problem" role="alert" class="relay-problem text-sm">
                <p>{{ problem }}</p>
                <AgentCommand v-if="allow" :command="allow" class="mt-1.5" />
            </div>
            <div class="flex flex-wrap gap-2">
                <UButton data-check :loading="busy === 'check'" :disabled="busy !== ''" @click="check()">{{ busy === 'check' ? 'Checking…' : 'Check' }}</UButton>
                <UButton color="neutral" variant="soft" data-new-folder :loading="busy === 'prepare'" :disabled="busy !== ''" @click="newFolder">Download a new folder</UButton>
                <UButton color="neutral" variant="ghost" :disabled="busy !== ''" @click="relay?.active ? change('cancel') : step = 'closed'">{{ relay?.active ? 'Keep the current relay' : 'Later' }}</UButton>
            </div>
        </div>

        <p v-if="error" role="alert" class="text-sm text-(--md-error)">
            {{ error }}
            <UButton v-if="!relay" color="neutral" variant="link" size="sm" class="px-1" @click="load">Try again</UButton>
        </p>
    </div>
</template>

<style scoped>
.relay-state { display: flex; align-items: center; gap: 0.375rem; }
.relay-state[data-reach='yes'] { color: var(--md-success); }
.relay-state[data-reach='no'] { color: var(--md-warning); }
.relay-panel { display: flex; flex-direction: column; gap: 1rem; padding-top: 1rem; border-top: var(--md-border-width) solid var(--md-outline-variant); }
.relay-panel p { margin: 0; }
.relay-field { display: flex; flex-direction: column; gap: 0.25rem; }
.relay-steps { display: flex; flex-direction: column; gap: 0.75rem; margin: 0; padding-inline-start: 1.25rem; list-style: decimal; }
.relay-problem { color: var(--md-warning); }
</style>
