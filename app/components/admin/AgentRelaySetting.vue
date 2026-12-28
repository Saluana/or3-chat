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
const panel = ref<HTMLElement>();

async function focusControl(selector: string) {
    await nextTick();
    // A relay check can finish after the admin has moved to another setting.
    const active = document.activeElement;
    if (!panel.value || (active && !active.contains(panel.value) && !panel.value.contains(active))) return;
    panel.value.querySelector<HTMLElement>(selector)?.focus();
}
function closePanel() {
    error.value = '';
    failed.value = '';
    confirmingOff.value = false;
    step.value = 'closed';
    void focusControl('[data-continue], [data-change], [data-set-up]');
}
function confirmOff(confirm: boolean) {
    confirmingOff.value = confirm;
    error.value = '';
    void focusControl(confirm ? '[data-keep]' : '[data-off]');
}
function showSteps() {
    error.value = '';
    step.value = 'steps';
    void focusControl('ol');
}
function cancelEdit() {
    if (next.value) showSteps();
    else closePanel();
}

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
    address.value = typed(next.value?.url ?? relay.value?.active?.url);
    contact.value = next.value?.contact ?? relay.value?.active?.contact ?? '';
    error.value = '';
    step.value = 'address';
    void focusControl('input');
}
/** Every folder has a new secret, because OR3 doesn't keep it. */
async function prepare() {
    if (busy.value) return;
    busy.value = 'prepare';
    error.value = '';
    failed.value = '';
    try {
        const { secret, relay: saved } = await post<{ secret: string; relay: AgentRelayView }>({
            action: 'prepare', address: address.value, contact: contact.value.trim(),
        });
        relay.value = saved;
        showSteps();
        await downloadRelayFolder({ url: saved.draft!.url, contact: saved.draft!.contact, or3: site.origin, secret });
    } catch (failure) {
        error.value = say(failure, 'Couldn’t make the folder. Try again.');
    } finally {
        busy.value = '';
    }
}
async function check(reloaded = false) {
    busy.value = 'check';
    error.value = '';
    failed.value = '';
    try {
        const result = await checkRelay();
        if (result.ok) {
            relay.value = result.relay;
            closePanel();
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
        case 'name': return `${nextHost.value} doesn’t lead anywhere yet. Check the address and DNS settings, then try again.`;
        case 'silent': return `${nextHost.value} doesn’t answer securely yet. Check that the command is running there and that ports 80 and 443 are open. Its first certificate can take a minute.`;
        case 'secret': return 'The relay is running an older folder. Copy the newest one to that server and run the command again.';
        case 'no_way_back': return `The relay can’t reach OR3 at ${site.host}. Check that this address opens from that server too.`;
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
        closePanel();
    } catch (failure) {
        error.value = say(failure, 'Couldn’t change that. Try again.');
    }
    busy.value = '';
}
</script>

<template>
    <div class="flex flex-col gap-3 px-4 py-4 sm:px-5"
        ref="panel" data-agent-relay-setting :data-step="step"
        @keydown.esc="!busy && (confirmingOff ? confirmOff(false) : step === 'address' && cancelEdit())">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div class="min-w-0 flex-1">
                <p class="text-sm font-medium">Agents from other devices</p>
                <!-- Two lines, as the finished row has, so nothing below it moves. -->
                <div v-if="busy === 'load'" class="or3-loading-delay min-h-11" role="status">
                    <span class="sr-only">Loading…</span>
                </div>
                <template v-else-if="relay?.url">
                    <p class="mt-1 text-sm break-words text-(--md-on-surface-variant)">{{ host(relay.url) }}</p>
                    <p v-if="relay.url.includes('://')" role="status" class="relay-state mt-1 text-sm" :data-reach="reach">
                        <template v-if="reach === 'looking'">Checking…</template>
                        <template v-else-if="reach === 'yes'"><UIcon :name="iconOk" class="size-4 shrink-0" aria-hidden="true" /> Working</template>
                        <template v-else><UIcon :name="iconBad" class="size-4 shrink-0" aria-hidden="true" /> The relay isn’t working. Devices stay linked but can’t connect.</template>
                    </p>
                    <p v-if="relay.source === 'settings'" class="mt-1 text-sm text-(--md-on-surface-variant)">Set by your server’s settings.</p>
                </template>
                <p v-else-if="relay && step === 'closed'" class="mt-1 text-sm text-(--md-on-surface-variant)">
                    <template v-if="next">Finish setting up {{ nextHost }} to let linked devices connect.</template>
                    <template v-else>Set up a relay to use agents from other devices. The Mac app works without one.</template>
                </p>
                <p v-if="confirmingOff" :id="`${ids}-off`" class="mt-1 text-sm">
                    Linked devices stay linked but can’t connect until you turn the relay back on.
                </p>
            </div>
            <div v-if="relay && relay.source !== 'settings' && step === 'closed'" class="flex flex-wrap gap-2">
                <template v-if="confirmingOff">
                    <UButton color="neutral" variant="ghost" data-keep :disabled="!!busy" @click="confirmOff(false)">Cancel</UButton>
                    <UButton color="error" variant="soft" data-confirm-off :aria-describedby="`${ids}-off`"
                        :loading="busy === 'change'" @click="change('off')">Turn off relay</UButton>
                </template>
                <template v-else-if="relay.active">
                    <UButton v-if="reach === 'no'" color="neutral" variant="soft" @click="look">Try again</UButton>
                    <UButton color="neutral" variant="soft" data-change @click="edit">Change</UButton>
                    <UButton color="neutral" variant="ghost" data-off @click="confirmOff(true)">Turn off</UButton>
                </template>
                <UButton v-else-if="relay.draft" color="neutral" variant="soft" data-continue @click="showSteps">Continue</UButton>
                <UButton v-else color="neutral" variant="soft" data-set-up @click="edit">Set up</UButton>
            </div>
        </div>

        <form v-if="step === 'address'" class="relay-panel" @submit.prevent="prepare">
            <div class="relay-field">
                <label :for="`${ids}-address`" class="text-sm font-medium">Relay address</label>
                <p :id="`${ids}-address-help`" class="text-sm text-(--md-on-surface-variant)">Use a domain that points to a dedicated Linux server with Docker.</p>
                <UInput :id="`${ids}-address`" v-model="address" placeholder="relay.example.com" autocomplete="off" autocapitalize="off"
                    spellcheck="false" required maxlength="200" :disabled="!!busy" class="w-full max-w-sm" :aria-describedby="`${ids}-address-help`" />
            </div>
            <div class="relay-field">
                <label :for="`${ids}-contact`" class="text-sm font-medium">Your email</label>
                <p :id="`${ids}-contact-help`" class="text-sm text-(--md-on-surface-variant)">Let’s Encrypt uses this for the relay’s certificate.</p>
                <UInput :id="`${ids}-contact`" v-model="contact" type="email" autocomplete="email" required maxlength="254" :disabled="!!busy" class="w-full max-w-sm"
                    :aria-describedby="`${ids}-contact-help`" />
            </div>
            <p class="text-sm text-(--md-on-surface-variant)">
                The folder contains a secret. Keep it private.
                <template v-if="next">A new download replaces the previous setup secret.</template>
            </p>
            <div class="flex flex-wrap gap-2">
                <UButton type="submit" data-download :loading="busy === 'prepare'">{{ next ? 'Download new folder' : 'Download relay folder' }}</UButton>
                <UButton type="button" color="neutral" variant="ghost" :disabled="!!busy" @click="cancelEdit">Cancel</UButton>
            </div>
        </form>

        <div v-else-if="step === 'steps'" class="relay-panel">
            <ol tabindex="-1" aria-label="Set up the relay" class="relay-steps text-sm">
                <li>Copy the <strong>or3-relay</strong> folder to {{ nextHost }}.
                    <UButton color="neutral" variant="link" size="sm" class="px-1" data-edit-address
                        :disabled="!!busy" @click="edit">Edit or download again</UButton></li>
                <li>
                    In that folder, run
                    <AgentCommand :command="RELAY_COMMAND" class="mt-1.5 max-w-sm" />
                </li>
                <li>Check the relay. If it passes, OR3 starts using it immediately.</li>
            </ol>
            <div v-if="problem" role="alert" class="flex items-start gap-2 text-sm">
                <UIcon :name="iconBad" class="mt-0.5 size-4 shrink-0 text-(--md-warning)" aria-hidden="true" />
                <div class="min-w-0">
                    <p>{{ problem }}</p>
                    <AgentCommand v-if="allow" :command="allow" class="mt-1.5" />
                </div>
            </div>
            <div class="flex flex-wrap gap-2">
                <UButton data-check :loading="busy === 'check'" :disabled="busy !== ''" @click="check()">{{ busy === 'check' ? 'Checking…' : 'Check and activate' }}</UButton>
                <UButton color="neutral" variant="ghost" :disabled="busy !== ''" @click="relay?.active ? change('cancel') : closePanel()">{{ relay?.active ? 'Keep the current relay' : 'Later' }}</UButton>
            </div>
        </div>

        <p v-if="error" role="alert" class="text-sm text-(--md-error)">
            {{ error }}
            <UButton v-if="!relay" color="neutral" variant="link" size="sm" class="px-1" @click="load">Try again</UButton>
        </p>
    </div>
</template>

<style scoped>
[data-agent-relay-setting] { min-width: 0; overflow-wrap: anywhere; }
.relay-steps:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); outline-offset: 4px; }
.relay-state { display: flex; align-items: center; gap: 0.375rem; }
.relay-state[data-reach='yes'] > :first-child { color: var(--md-success); }
.relay-state[data-reach='no'] > :first-child { color: var(--md-warning); }
.relay-panel { display: flex; flex-direction: column; gap: 1rem; }
.relay-panel p { margin: 0; }
.relay-field { display: flex; flex-direction: column; gap: 0.25rem; }
.relay-steps { display: flex; flex-direction: column; gap: 0.75rem; margin: 0; padding-inline-start: 1.25rem; list-style: decimal; }
</style>
