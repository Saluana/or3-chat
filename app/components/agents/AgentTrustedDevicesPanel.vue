<script setup lang="ts">
/**
 * Link your device, and the devices already linked. Shown by the Mac app and by agent settings on the
 * computer running a connector. Everything here is the connector's answer: it draws the Allow dialog,
 * and nothing on this screen can grant access by itself.
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { isHostClient } from '~/composables/agents/agentTransport';
import { useIcon } from '~/composables/useIcon';
import { useLinkedDevices } from '~/features/desktop/useLinkedDevices';
import { desktopBridge, linkPageUrl } from '~/features/desktop/shell';
import { useServer } from '~/features/desktop/useServer';
import './agent-rows.css';
import { refocus } from './link/refocus';
import { relativeTime } from '~~/shared/agents/copy';
import { agentNames } from '~~/shared/agents/names';
import { linkErrorText, type LinkedDevice, type LinkedDeviceChange, type LinkOffer } from '../../../packages/agent-link/src/contract';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ computerName?: string }>();

const session = useAgentSession();
const onHost = isHostClient();
const bridge = desktopBridge();
const ids = useId();
const iconNext = useIcon('ui.chevron.down');
const iconShield = useIcon('ui.shield');

const host = computed(() => (props.computerName ?? session.state.host?.hostName ?? 'your computer').replace(/\.local$/, ''));
/** The person is sitting at it when this is the Mac app. */
const here = computed(() => bridge ? 'this Mac' : host.value);
const { host: site, inUse: signedIn } = useServer();
const { link, devices, loaded, available, start, cancel, change, allowAgain, remove, stopAll } = useLinkedDevices();

const root = ref<HTMLElement>();
/** The button that was pressed is gone, so the keyboard goes to what took its place. */
async function focusOn(selector: string) {
    await nextTick();
    root.value?.querySelector<HTMLElement>(selector)?.focus();
}

const busy = ref('');
const error = ref('');
const notice = ref('');
async function run(name: string, action: () => Promise<{ ok: boolean; error?: string }>) {
    busy.value = name;
    error.value = '';
    notice.value = '';
    const result = await action();
    busy.value = '';
    if (!result.ok && result.error) error.value = result.error;
    return result.ok;
}

/** Said once, until the first device has been linked. */
const NOTICE_KEY = 'or3:agents:link-notice';
const seen = () => {
    try {
        return localStorage.getItem(NOTICE_KEY) === 'seen';
    } catch {
        return false;
    }
};
const trustNotice = ref(!seen());
watch(() => link.value.phase === 'done' || devices.value.length > 0, linked => {
    if (!linked) return;
    try {
        localStorage.setItem(NOTICE_KEY, 'seen');
    } catch { /* Said again next time. */ }
    trustNotice.value = false;
});

/** Opens the OR3 site with the offer, so the person's other device can find this computer. */
const offered = ref<boolean>();
/** Without a workspace in this app, only the browser can say whose computer this is. */
const inBrowser = computed(() => !(offered.value ?? (bridge && signedIn.value)));
async function openLinkPage(offer: LinkOffer) {
    offered.value = undefined;
    try {
        // Someone signed in to their workspace in this app needs no browser.
        if (bridge) offered.value = await bridge.openLink(linkPageUrl((await bridge.settings()).siteOrigin, offer)) === 'sent';
        else window.open(linkPageUrl(window.location.origin, offer), '_blank', 'noopener');
    } catch {
        offered.value = false;
        error.value = 'Couldn’t open your browser. Try again.';
    }
}

async function startLinking() {
    if (!await run('start', start)) return;
    void focusOn('[data-open-page], [data-cancel-link]');
    // Only the Mac app may open a tab by itself. A browser would block it.
    if (bridge && link.value.phase === 'waiting') await openLinkPage(link.value.offer);
}

async function cancelLinking() {
    if (await run('cancel', cancel)) void focusOn('[data-link-device]');
}

// Cancel goes once the devices match or the try ends, wherever that was decided.
watch(() => link.value.phase, (now, before) => {
    if (before === 'waiting' || before === 'code')
        void refocus(root.value, now === 'code' ? '[data-cancel-link]' : '[data-link-device]');
});

const ENDED = {
    offer_expired: 'That took too long. Nothing was linked.',
    cancelled: 'Linking was cancelled.',
    link_refused: 'That device wasn’t allowed. Nothing was linked.',
} as const;
const ended = computed(() => {
    if (link.value.phase !== 'ended') return '';
    const { reason } = link.value;
    return reason in ENDED ? ENDED[reason as keyof typeof ENDED] : linkErrorText(reason as 'code_mismatch', host.value);
});
const retryLabel = computed(() => link.value.phase === 'ended' && link.value.reason !== 'cancelled' ? 'Try again' : 'Link your device');

function askRemove(deviceId: string) {
    confirmingRemove.value = deviceId;
    void focusOn('[data-keep-device]');
}
function keepDevice(deviceId: string) {
    confirmingRemove.value = '';
    void focusOn(`[data-remove="${deviceId}"]`);
}
function askStop(asking: boolean) {
    confirmingStop.value = asking;
    void focusOn(asking ? '[data-keep-all]' : '[data-stop-all]');
}

const openDevice = ref('');
const confirmingRemove = ref('');
const confirmingStop = ref(false);
/** The connector asks in a macOS dialog before approvals are turned on. */
const asking = ref('');

const lastUsed = (device: LinkedDevice) => device.connected ? 'Connected now' :
    device.lastUsedAt ? `Used ${relativeTime(device.lastUsedAt)}` : 'Never used';

async function update(device: LinkedDevice, next: LinkedDeviceChange) {
    error.value = '';
    notice.value = '';
    if (next.approvals) asking.value = device.deviceId;
    const result = await change(device.deviceId, next);
    if (next.approvals) asking.value = '';
    if (!result.ok && result.error) error.value = result.error;
}

const agents = computed(() => {
    const names = agentNames(session.state.bindings);
    return session.state.bindings.map((binding, index) => ({ id: binding.id, name: names[index]! }));
});
const onlyAgent = (device: LinkedDevice, agentId: string) => device.agentIds.length === 1 && device.agentIds[0] === agentId;
function toggleAgent(device: LinkedDevice, agentId: string, on: boolean) {
    const next = on ? [...device.agentIds, agentId] : device.agentIds.filter(id => id !== agentId);
    if (next.length) void update(device, { agentIds: next });
}

async function removeDevice(device: LinkedDevice) {
    confirmingRemove.value = '';
    const gone = await run(`remove ${device.deviceId}`, () => remove(device.deviceId));
    if (gone) notice.value = `${device.name} was removed. What it already saw can’t be taken back.`;
    void refocus(root.value, gone ? '[data-access], [data-link-device]' : `[data-remove="${device.deviceId}"]`);
}

async function allow(device: LinkedDevice) {
    await run(device.deviceId, () => allowAgain(device.deviceId));
    void refocus(root.value, '[data-allow-again], [data-access]');
}

async function stopEverything() {
    confirmingStop.value = false;
    const stopped = await run('stop', stopAll);
    if (stopped) notice.value = 'All access stopped.';
    void refocus(root.value, stopped ? '[data-link-device]' : '[data-stop-all]');
}

/** Not once that device is gone again. */
const linked = computed(() => {
    const state = link.value;
    return state.phase === 'done' && devices.value.some(device => device.name === state.deviceName) ? state.deviceName : '';
});
</script>

<template>
    <div ref="root" class="devices">
        <p v-if="!onHost" class="devices__muted">Do this on {{ host }}.</p>
        <template v-else>
            <p v-if="error" role="alert" class="devices__error">{{ error }}</p>

            <ul v-if="devices.length" class="devices__list" aria-label="Linked devices">
                <li v-for="device in devices" :key="device.deviceId" class="devices__item">
                    <div v-if="confirmingRemove === device.deviceId" class="devices__confirm" role="group"
                        :aria-labelledby="`${ids}-remove`" @keydown.esc.prevent.stop="keepDevice(device.deviceId)">
                        <p :id="`${ids}-remove`">Remove {{ device.name }}? It stops right away. What it already saw can’t be taken back.</p>
                        <div class="devices__actions">
                            <UButton color="error" variant="soft" data-confirm-remove @click="removeDevice(device)">Remove</UButton>
                            <UButton color="neutral" variant="ghost" data-keep-device
                                    @click="keepDevice(device.deviceId)">Keep</UButton>
                        </div>
                    </div>
                    <template v-else>
                        <div class="devices__row agent-wide-row">
                            <div class="devices__who">
                                <p class="devices__name">{{ device.name }}</p>
                                <p v-if="device.blocked" class="devices__blocked">Blocked after too many wrong PINs.</p>
                                <p v-else class="devices__muted devices__facts">
                                    <span>{{ lastUsed(device) }}</span>
                                    <span v-if="device.approvals">Can approve</span>
                                </p>
                            </div>
                            <UButton color="neutral" variant="ghost" size="sm" square data-access
                                :aria-label="`Access for ${device.name}`" title="Access"
                                :aria-expanded="openDevice === device.deviceId"
                                :aria-controls="openDevice === device.deviceId ? `${ids}-${device.deviceId}` : undefined"
                                @click="openDevice = openDevice === device.deviceId ? '' : device.deviceId">
                                <UIcon :name="iconNext" class="size-4 transition-transform motion-reduce:transition-none"
                                    :class="{ 'rotate-180': openDevice === device.deviceId }" />
                            </UButton>
                        </div>
                        <div v-if="device.blocked" class="devices__actions">
                            <UButton color="primary" variant="soft" data-allow-again :loading="busy === device.deviceId"
                                @click="allow(device)">Allow again</UButton>
                        </div>
                        <div v-if="openDevice === device.deviceId" :id="`${ids}-${device.deviceId}`" class="devices__access">
                            <div class="devices__switch agent-wide-row">
                                <label :for="`${ids}-approve-switch`">
                                    <span :id="`${ids}-approve`" class="devices__label">Approvals from this device</span>
                                    <span :id="`${ids}-approve-hint`" class="devices__muted" :role="asking === device.deviceId ? 'status' : undefined">
                                        {{ asking === device.deviceId ? `Answer the question on ${here}.`
                                            : device.thisMac ? 'Asks for your Mac’s password or Touch ID every time.' : 'Asks for its passkey every time.' }}
                                    </span>
                                </label>
                                <USwitch :id="`${ids}-approve-switch`" :aria-labelledby="`${ids}-approve`" :aria-describedby="`${ids}-approve-hint`" :model-value="device.approvals"
                                    :disabled="asking !== ''" @update:model-value="update(device, { approvals: $event })" />
                            </div>
                            <div class="devices__switch agent-wide-row">
                                <label :for="`${ids}-read-switch`">
                                    <span :id="`${ids}-read`" class="devices__label">Also lock reading</span>
                                </label>
                                <USwitch :id="`${ids}-read-switch`" :aria-labelledby="`${ids}-read`" :model-value="device.lockReading"
                                    @update:model-value="update(device, { lockReading: $event })" />
                            </div>
                            <fieldset v-if="agents.length" class="devices__agents">
                                <legend class="devices__label">Agents it can use</legend>
                                <p v-if="device.agentIds.length === 1" :id="`${ids}-agent-hint`" class="devices__muted">Keep at least one agent selected.</p>
                                <label v-for="agent in agents" :key="agent.id">
                                    <input type="checkbox" :checked="device.agentIds.includes(agent.id)"
                                        :disabled="onlyAgent(device, agent.id)"
                                        :aria-describedby="onlyAgent(device, agent.id) ? `${ids}-agent-hint` : undefined"
                                        @change="toggleAgent(device, agent.id, ($event.target as HTMLInputElement).checked)" />
                                    {{ agent.name }}
                                </label>
                            </fieldset>
                            <UButton color="error" variant="ghost" class="-ms-2.5 self-start" :data-remove="device.deviceId" :loading="busy === `remove ${device.deviceId}`" :disabled="busy !== ''"
                                :aria-label="`Remove ${device.name}`" @click="askRemove(device.deviceId)">Remove</UButton>
                        </div>
                    </template>
                </li>
            </ul>

            <section v-if="available" class="devices__link" aria-live="polite" :aria-busy="busy === 'start'">
                <template v-if="link.phase === 'waiting'">
                    <ol class="devices__steps">
                        <li v-if="inBrowser">
                            {{ bridge ? 'In the browser page that opened on this Mac' : 'Open the linking page here' }}, sign in and choose Link your device.
                        </li>
                        <li>On your other device, open <strong>{{ bridge ? site : 'OR3' }}</strong> and sign in with the same account.</li>
                        <li>Choose Agents, then Link your device.</li>
                        <li>Come back here to compare the code.</li>
                    </ol>
                    <div class="devices__actions">
                        <UButton v-if="inBrowser" color="neutral" variant="soft" data-open-page
                            @click="openLinkPage(link.offer)">{{ bridge ? 'Open it again' : 'Open linking page' }}</UButton>
                        <UButton color="neutral" variant="ghost" data-cancel-link :disabled="busy !== ''"
                            @click="cancelLinking">Cancel</UButton>
                    </div>
                </template>

                <div v-else-if="link.phase === 'code'" class="devices__match" role="group" :aria-labelledby="`${ids}-code`">
                    <p :id="`${ids}-code`" class="devices__match-name">{{ link.deviceName }}</p>
                    <p class="devices__code" aria-hidden="true">{{ link.code }}</p>
                    <!-- One digit at a time, to compare by ear. -->
                    <p class="sr-only">Matching code {{ link.code.replace(/\D/g, '').split('').join(' ') }}</p>
                    <p class="devices__muted">
                        If your other device shows the same code, choose Allow on {{ here }}.
                    </p>
                    <div class="devices__actions">
                        <UButton color="neutral" variant="ghost" data-cancel-link :disabled="busy !== ''"
                            @click="cancelLinking">Cancel</UButton>
                    </div>
                </div>

                <template v-else-if="loaded || session.state.status !== 'ready'">
                    <p v-if="linked" class="devices__success">{{ linked }} is linked.</p>
                    <p v-else-if="ended" class="devices__muted">{{ ended }}</p>
                    <div class="devices__actions">
                        <UButton color="primary" data-link-device :variant="devices.length ? 'soft' : 'solid'"
                            :loading="busy === 'start'" :disabled="busy !== '' || session.state.status !== 'ready'"
                            @click="startLinking">{{ retryLabel }}</UButton>
                    </div>
                    <p v-if="bridge && !signedIn" class="devices__muted">
                        This opens {{ site }} in your browser, so your account can find this Mac.
                    </p>
                </template>

                <p v-if="trustNotice && !devices.length" class="devices__trust">
                    <UIcon :name="iconShield" class="devices__trust-icon" aria-hidden="true" />
                    Only link devices on an OR3 site you trust.
                </p>
            </section>

            <p v-else-if="!devices.length" class="devices__muted">{{ linkErrorText('no_relay') }}</p>

            <p v-if="notice" class="devices__muted" role="status">{{ notice }}</p>

            <div v-if="devices.length" class="devices__stop">
                <div v-if="confirmingStop" class="devices__confirm" role="group" :aria-labelledby="`${ids}-stop`"
                    @keydown.esc.prevent.stop="askStop(false)">
                    <p :id="`${ids}-stop`">Stop all access? Every linked device stops right away. To use one again, you have to link it again.</p>
                    <div class="devices__actions">
                        <UButton color="error" variant="soft" data-confirm-stop @click="stopEverything">Stop all access</UButton>
                        <UButton color="neutral" variant="ghost" data-keep-all @click="askStop(false)">Keep</UButton>
                    </div>
                </div>
                <UButton v-else color="error" variant="ghost" class="-ms-2.5" data-stop-all :loading="busy === 'stop'" :disabled="busy !== ''"
                    @click="askStop(true)">Stop all access</UButton>
            </div>
        </template>
    </div>
</template>

<style scoped>
.devices { display: flex; flex-direction: column; gap: 1.25rem; color: var(--md-on-surface); }
.devices p { margin: 0; }
.devices__muted { font-size: 0.8125rem; line-height: 1.45; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.devices__error { font-size: 0.875rem; color: var(--md-error); }
.devices__link { display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; }
.devices__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.devices__success { font-size: 0.9375rem; color: var(--md-success); }
.devices__steps { display: flex; flex-direction: column; gap: 0.5rem; margin: 0; padding-inline-start: 1.375rem; list-style: decimal; font-size: 0.9375rem; line-height: 1.45; }
.devices__steps li { padding-inline-start: 0.25rem; }
.devices__steps li::marker { color: var(--md-on-surface-variant); font-variant-numeric: tabular-nums; }
.devices__steps strong { font-weight: 600; overflow-wrap: anywhere; }
.devices__trust { display: flex; align-items: center; gap: 0.5rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.devices__trust-icon { flex: none; width: 1rem; height: 1rem; }
.devices__match {
    display: flex;
    width: 100%;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 1.5rem 1rem;
    border: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent);
    border-radius: var(--md-border-radius-large);
    text-align: center;
}
.devices__match-name { font-size: 0.9375rem; font-weight: 600; overflow-wrap: anywhere; }
.devices__code { font-size: clamp(2.25rem, 12vw, 3rem); font-weight: 700; line-height: 1.15; letter-spacing: 0.08em; white-space: nowrap; font-variant-numeric: tabular-nums; }
.devices__match .devices__muted { max-width: 22rem; text-wrap: balance; }
.devices__list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.devices__item { display: flex; flex-direction: column; gap: 0.75rem; padding: 0.875rem 0; border-top: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.devices__item:last-child { border-bottom: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.devices__row { position: relative; display: flex; align-items: center; gap: 0.25rem; }
.devices__row [data-access] { position: static; scale: none !important; }
.devices__row [data-access]::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.devices__who { flex: 1; min-width: 0; }
.devices__name { font-size: 0.9375rem; font-weight: 600; overflow-wrap: anywhere; }
.devices__facts { display: flex; flex-wrap: wrap; column-gap: 0.75rem; }
.devices__blocked { font-size: 0.8125rem; color: var(--md-warning); }
.devices__access { display: flex; flex-direction: column; gap: 1rem; padding: 0.25rem 0 0.25rem; }
.devices__switch { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.devices__switch > label::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.devices__switch > label { display: flex; flex-direction: column; min-width: 0; }
.devices__label { font-size: 0.875rem; font-weight: 500; }
.devices__agents { display: flex; flex-direction: column; gap: 0.5rem; margin: 0; padding: 0; border: 0; }
.devices__agents legend { margin-bottom: 0.25rem; padding: 0; }
.devices__agents label { display: flex; align-items: center; gap: 0.625rem; min-height: 1.75rem; font-size: 0.875rem; }
.devices__agents input { width: 1.125rem; height: 1.125rem; flex: none; accent-color: var(--md-primary); }
.devices__confirm { display: flex; flex-direction: column; gap: 0.625rem; font-size: 0.875rem; overflow-wrap: anywhere; }
</style>
