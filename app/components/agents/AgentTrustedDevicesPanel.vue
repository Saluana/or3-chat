<script setup lang="ts">
/**
 * Link your device, and the devices already linked. Shown by the Mac app and by agent settings on the
 * computer running a connector. Everything here is the connector's answer: it draws the Allow dialog,
 * and nothing on this screen can grant access by itself.
 */
import { agentPairPage } from '~/utils/agents-pair-page';
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { isHostClient } from '~/composables/agents/agentTransport';
import { useIcon } from '~/composables/useIcon';
import { useLinkedDevices } from '~/features/desktop/useLinkedDevices';
import { desktopBridge, linkPageUrl } from '~/features/desktop/shell';
import { useServer } from '~/features/desktop/useServer';
import './agent-rows.css';
import DeviceSyncArt from '~/components/ui/DeviceSyncArt.vue';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import { refocus } from './link/refocus';
import { relativeTime } from '~~/shared/agents/copy';
import { agentNames } from '~~/shared/agents/names';
import { linkErrorText, UNLOCK_MINUTES, type LinkedDevice, type LinkedDeviceChange, type LinkOffer } from '../../../packages/agent-link/src/contract';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ computerName?: string; linkingDisabled?: boolean; standalone?: boolean; dashboard?: boolean }>();

const session = useAgentSession();
const onHost = isHostClient();
const bridge = desktopBridge();
const ids = useId();
const iconLock = useIcon('ui.lock');
const iconNext = useIcon('ui.chevron.down');
const iconShield = useIcon('ui.shield');
const unlockPeriods = UNLOCK_MINUTES.map(value => ({
    value,
    label: value < 60 ? `${value} minutes` : value === 60 ? '1 hour' : `${value / 60} hours`,
}));
const canApprove = (device: LinkedDevice) => device.thisMac || device.unlockMethod === 'passkey';

const host = computed(() => (props.computerName ?? session.state.host?.hostName ?? 'your computer').replace(/\.local$/, ''));
/** The person is sitting at it when this is the Mac app. */
const here = computed(() => bridge ? 'this Mac' : host.value);
const { host: site, inUse: signedIn } = useServer();
const { link, devices, loaded, available, start, cancel, change, allowAgain, remove, stopAll } = useLinkedDevices();

// Read the configured origin directly. A fallback server address could take the phone to another site.
const pairOrigin = ref('');
watch(() => link.value.phase, async (phase, _, onCleanup) => {
    pairOrigin.value = '';
    if (phase !== 'waiting') return;
    let current = true;
    onCleanup(() => { current = false; });
    const origin = bridge ? (await bridge.settings().catch(() => undefined))?.siteOrigin : window.location.origin;
    if (current && origin) pairOrigin.value = origin;
}, { immediate: true });
const pairPage = computed(() => pairOrigin.value ? agentPairPage(pairOrigin.value) : undefined);
const expires = computed(() => {
    const state = link.value;
    const at = state.phase === 'waiting' ? state.offer.endsAt : state.phase === 'code' ? state.endsAt : undefined;
    return at ? new Date(at).toLocaleTimeString() : '';
});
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
    if (props.linkingDisabled || !await run('start', start)) return;
    void focusOn('[data-open-page], [data-cancel-link]');
    // Only the Mac app may open a tab by itself. A browser would block it.
    if (!props.linkingDisabled && bridge && link.value.phase === 'waiting') await openLinkPage(link.value.offer);
}

// The explicit menu bar action opens this panel and reuses an offer already in progress.
async function beginLink() {
    if (!bridge || !onHost || !loaded.value || !available.value || busy.value ||
        session.state.status !== 'ready' || session.state.host?.userEnabled === false ||
        link.value.phase === 'waiting' || link.value.phase === 'code') return;
    await startLinking();
}
defineExpose({ beginLink });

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
const firstLink = computed(() => props.standalone && !devices.value.length &&
    link.value.phase !== 'waiting' && link.value.phase !== 'code');
const retryLabel = computed(() => link.value.phase === 'ended' && link.value.reason !== 'cancelled' ? 'Try again' : 'Link your device');
const linkRow = computed(() => props.dashboard && signedIn.value && !devices.value.length &&
    link.value.phase === 'off' && !error.value && !notice.value);
const trustMessage = 'Only link devices on an OR3 site you trust.';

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
function liveAgentIds(device: LinkedDevice) {
    const live = new Set(agents.value.map(agent => agent.id));
    return device.agentIds.filter(id => live.has(id));
}
function onlyAgent(device: LinkedDevice, agentId: string) {
    const live = liveAgentIds(device);
    return live.length === 1 && live[0] === agentId;
}
function toggleAgent(device: LinkedDevice, agentId: string, on: boolean) {
    const base = liveAgentIds(device);
    const next = on ? [...new Set([...base, agentId])] : base.filter(id => id !== agentId);
    if (next.length) void update(device, { agentIds: next });
}

async function unblockDevice(device: LinkedDevice) {
    if (await run(device.deviceId, () => allowAgain(device.deviceId)))
        void focusOn(`[data-access="${device.deviceId}"]`);
}

async function removeDevice(device: LinkedDevice) {
    const list = devices.value;
    const index = list.findIndex(item => item.deviceId === device.deviceId);
    const fallbackId = list[index + 1]?.deviceId ?? list[index - 1]?.deviceId;
    confirmingRemove.value = '';
    const gone = await run(`remove ${device.deviceId}`, () => remove(device.deviceId));
    if (gone) notice.value = `${device.name} was removed. What it already saw can’t be taken back.`;
    void refocus(root.value, gone ? (fallbackId ? `[data-access="${fallbackId}"]` : '[data-link-device]') : `[data-remove="${device.deviceId}"]`);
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
    return state.phase === 'done' && devices.value.some(device => device.deviceId === state.deviceId) ? state.deviceName : '';
});
</script>

<template>
    <div ref="root" class="devices" :class="{ 'dashboard-list-body': dashboard && !linkRow }">
        <p v-if="!onHost" class="devices__muted">Do this on {{ host }}.</p>
        <template v-else>
            <p v-if="error" role="alert" class="devices__error">{{ error }}</p>

            <ul v-if="devices.length" class="devices__list" aria-label="Linked devices">
                <li v-for="device in devices" :key="device.deviceId" class="devices__item">
                    <div v-if="confirmingRemove === device.deviceId" class="devices__confirm" role="group"
                        :aria-labelledby="`${ids}-remove`" @keydown.esc.prevent.stop="keepDevice(device.deviceId)">
                        <p :id="`${ids}-remove`">Remove {{ device.name }}? It stops right away. What it already saw can’t be taken back.</p>
                        <div class="devices__actions">
                            <UButton size="sm" color="error" variant="soft" data-confirm-remove @click="removeDevice(device)">Remove</UButton>
                            <UButton size="sm" color="neutral" variant="ghost" data-keep-device
                                    @click="keepDevice(device.deviceId)">Keep</UButton>
                        </div>
                    </div>
                    <template v-else>
                        <div class="devices__row agent-wide-row">
                            <button type="button" class="devices__disclosure" :data-access="device.deviceId"
                                :aria-expanded="openDevice === device.deviceId"
                                :aria-controls="openDevice === device.deviceId ? `${ids}-${device.deviceId}` : undefined"
                                @click="openDevice = openDevice === device.deviceId ? '' : device.deviceId">
                                <span class="devices__name">{{ device.name }}</span>
                                <span v-if="device.blocked" class="devices__blocked">
                                    <UIcon :name="iconLock" class="size-3.5 shrink-0" aria-hidden="true" />
                                    Blocked after too many wrong PINs
                                </span>
                                <span v-else class="devices__muted devices__facts">
                                    <span>{{ lastUsed(device) }}</span>
                                    <span v-if="device.approvals">Can approve</span>
                                </span>
                            </button>
                            <UButton v-if="device.blocked" size="sm" color="neutral" variant="soft" data-allow-again
                                class="relative z-1 shrink-0" :loading="busy === device.deviceId" :disabled="busy !== ''"
                                :aria-label="`Allow again for ${device.name}`"
                                @click="unblockDevice(device)">Allow again</UButton>
                            <UIcon :name="iconNext" aria-hidden="true" class="size-4 shrink-0 transition-transform motion-reduce:transition-none"
                                :class="{ 'rotate-180': openDevice === device.deviceId }" />
                        </div>
                        <div v-if="openDevice === device.deviceId" :id="`${ids}-${device.deviceId}`" class="devices__access">
                            <p class="devices__muted">Linked {{ new Date(device.linkedAt).toLocaleString() }}</p>
                            <div class="devices__period">
                                <label :for="`${ids}-period`" class="devices__label">Lock after</label>
                                <USelect :id="`${ids}-period`" :items="unlockPeriods" size="sm" class="min-w-32"
                                    :model-value="device.unlockMinutes ?? UNLOCK_MINUTES[0]"
                                    :aria-describedby="`${ids}-period-note`"
                                    @update:model-value="update(device, { unlockMinutes: $event })" />
                            </div>
                            <p :id="`${ids}-period-note`" class="devices__muted">
                                Each send restarts the timer. Longer times apply after the next unlock.
                            </p>
                            <div v-if="canApprove(device)" class="devices__switch agent-wide-row">
                                <label :for="`${ids}-approve-switch`">
                                    <span :id="`${ids}-approve`" class="devices__label">Approvals from this device</span>
                                    <span v-if="!device.thisMac && asking !== device.deviceId" class="devices__muted">Requires a passkey on {{ device.name }}.</span>
                                    <span v-if="asking === device.deviceId" role="status" class="devices__muted">Answer the question on this Mac.</span>
                                </label>
                                <USwitch :id="`${ids}-approve-switch`" :aria-labelledby="`${ids}-approve`" :aria-describedby="device.blocked ? undefined : `${ids}-approve-hint`" :model-value="device.approvals"
                                    :disabled="asking !== ''" @update:model-value="update(device, { approvals: $event })" />
                            </div>
                            <p v-else-if="device.unlockMethod === 'pin' && !device.blocked" class="devices__muted pt-2">
                                To enable approvals, choose Use a passkey in agent settings → Connection on {{ device.name }}.
                            </p>
                            <div class="devices__switch agent-wide-row">
                                <label :for="`${ids}-read-switch`">
                                    <span :id="`${ids}-read`" class="devices__label">Also lock reading</span>
                                    <span class="devices__muted">Hide chats until this device unlocks.</span>
                                </label>
                                <USwitch :id="`${ids}-read-switch`" :aria-labelledby="`${ids}-read`" :model-value="device.lockReading"
                                    @update:model-value="update(device, { lockReading: $event })" />
                            </div>
                            <fieldset v-if="agents.length" class="devices__agents">
                                <legend class="devices__label">Shared agents</legend>
                                <p v-if="liveAgentIds(device).length === 1" :id="`${ids}-agent-hint`" class="devices__muted">Keep at least one agent selected.</p>
                                <label class="agent-wide-row" v-for="agent in agents" :key="agent.id">
                                    <input type="checkbox" :checked="device.agentIds.includes(agent.id)"
                                        :disabled="onlyAgent(device, agent.id)"
                                        :aria-describedby="onlyAgent(device, agent.id) ? `${ids}-agent-hint` : undefined"
                                        @change="toggleAgent(device, agent.id, ($event.target as HTMLInputElement).checked)" />
                                    {{ agent.name }}
                                </label>
                            </fieldset>
                            <UButton size="sm" color="error" variant="ghost" class="devices__danger -ms-3 self-start" :data-remove="device.deviceId" :loading="busy === `remove ${device.deviceId}`" :disabled="busy !== ''"
                                :aria-label="`Remove ${device.name}`" @click="askRemove(device.deviceId)">Remove</UButton>
                        </div>
                    </template>
                </li>
            </ul>

            <section v-if="available && !linkingDisabled && (!bridge || session.state.host?.userEnabled !== false)" class="devices__link" :class="{ 'devices__link--intro': firstLink }" aria-live="polite" :aria-busy="busy === 'start'">
                <template v-if="link.phase === 'waiting'">
                    <div v-if="pairPage" class="devices__scan">
                        <img class="devices__qr" :src="pairPage.image" :alt="`QR code for ${pairPage.address}`" />
                        <div>
                            <p class="devices__label">Scan with your phone</p>
                            <p class="devices__muted">Or open <strong class="select-all">{{ pairPage.address }}</strong></p>
                        </div>
                    </div>
                    <ol class="devices__steps">
                        <li v-if="inBrowser">
                            {{ bridge ? 'In the browser page that opened on this Mac' : 'Open the linking page here' }}, sign in and choose Link your device.
                        </li>
                        <li v-if="pairPage">On your phone, sign in with the same account and choose <strong>Link your device</strong>.</li>
                        <li v-else>On your other device, sign in to OR3 with the same account and choose <strong>Agents → Link your device</strong>.</li>
                        <li>Compare the six digits on both screens before allowing access on {{ here }}.</li>
                    </ol>
                    <p class="devices__muted">Request expires at {{ expires }}.</p>
                    <div class="devices__actions">
                        <UButton v-if="inBrowser" size="sm" color="neutral" variant="soft" data-open-page
                            @click="openLinkPage(link.offer)">{{ bridge ? 'Open it again' : 'Open linking page' }}</UButton>
                        <UButton size="sm" color="neutral" variant="ghost" data-cancel-link :disabled="busy !== ''"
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
                        <UButton size="sm" color="neutral" variant="ghost" data-cancel-link :disabled="busy !== ''"
                            @click="cancelLinking">Cancel</UButton>
                    </div>
                </div>

                <template v-else-if="loaded || session.state.status !== 'ready'">
                    <template v-if="firstLink">
                        <DeviceSyncArt class="devices__illustration" />
                        <h3>Use your agents on another device</h3>
                    </template>
                    <p v-if="linked" class="devices__success">{{ linked }} is linked.</p>
                    <p v-else-if="ended" class="devices__muted">{{ ended }}</p>
                    <p v-if="bridge && !signedIn" class="devices__muted">
                        This opens <strong>{{ site }}</strong> in your browser.
                    </p>
                    <DashboardListRow v-if="linkRow" data-link-device icon-token="glyph.smartphone" label="Link device"
                        :description="trustNotice ? trustMessage : 'Use your agents on another device'"
                        :disabled="busy !== '' || session.state.status !== 'ready'" @click="startLinking" />
                    <div v-else class="devices__actions">
                        <UButton :size="firstLink ? 'lg' : 'sm'" color="primary" data-link-device :variant="devices.length ? 'soft' : 'solid'"
                            :loading="busy === 'start'" :disabled="busy !== '' || session.state.status !== 'ready'"
                            @click="startLinking">{{ retryLabel }}</UButton>
                    </div>
                </template>

                <p v-if="trustNotice && !devices.length && !linkRow" class="devices__trust">
                    <UIcon :name="iconShield" class="devices__trust-icon" aria-hidden="true" />
                    {{ trustMessage }}
                </p>
            </section>

            <p v-else-if="!available && !devices.length" class="devices__muted">{{ linkErrorText('no_relay') }}</p>

            <p v-if="notice" class="devices__muted" role="status">{{ notice }}</p>

            <div v-if="devices.length" class="devices__stop">
                <div v-if="confirmingStop" class="devices__confirm" role="group" :aria-labelledby="`${ids}-stop`"
                    @keydown.esc.prevent.stop="askStop(false)">
                    <p :id="`${ids}-stop`">Stop all access? Every linked device stops right away. To use one again, you have to link it again.</p>
                    <div class="devices__actions">
                        <UButton size="sm" color="error" variant="soft" data-confirm-stop @click="stopEverything">Stop all access</UButton>
                        <UButton size="sm" color="neutral" variant="ghost" data-keep-all @click="askStop(false)">Keep</UButton>
                    </div>
                </div>
                <UButton v-else size="sm" color="error" variant="ghost" class="devices__danger -ms-3" data-stop-all :loading="busy === 'stop'" :disabled="busy !== ''"
                    @click="askStop(true)">Stop all access</UButton>
            </div>
        </template>
    </div>
</template>

<style scoped>
.devices { display: flex; flex-direction: column; gap: 1.25rem; color: var(--md-on-surface); }
.devices p { margin: 0; }
.devices__muted { font-size: 0.8125rem; line-height: 1.45; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.devices__error { font-size: 0.875rem; color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); }
.devices__danger { color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); }
.devices__link { display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; }
.devices:has(.devices__link--intro) { flex: 1 0 auto; }
.devices__link--intro {
    flex: 1;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 1.25rem 0.75rem;
    text-align: center;
    text-wrap: balance;
}
.devices__illustration { width: min(100%, 13rem); margin-bottom: 0.75rem; }
.devices__link--intro h3 { margin: 0; font-size: 1.125rem; line-height: 1.3; font-weight: 600; }
.devices__link--intro .devices__actions { margin-block: 0.875rem 0.5rem; }
.devices__link--intro [data-link-device] { min-height: 2.75rem; padding-inline: 1.5rem; }
.devices__link--intro .devices__trust { font-size: 0.75rem; gap: 0.375rem; }
@media (max-height: 600px) {
    .devices__link--intro { padding-block: 0.25rem; }
    .devices__illustration { width: 6.5rem; margin-bottom: 0.25rem; }
    .devices__link--intro .devices__actions { margin-block: 0.375rem 0; }
}
.devices__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.devices__success { font-size: 0.9375rem; color: color-mix(in srgb, var(--md-success) 65%, var(--md-on-surface)); }
.devices__scan { display: flex; flex-wrap: wrap; align-items: center; gap: 1rem; }
.devices__scan > div { flex: 1 1 9rem; min-width: 0; }
.devices__qr { width: 9rem; max-width: 100%; aspect-ratio: 1; border-radius: var(--md-border-radius-small); }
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
.devices__item { display: flex; flex-direction: column; padding-block: 0.375rem; border-top: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.devices__item:last-child { border-bottom: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.devices__row { position: relative; display: flex; align-items: center; gap: 0.75rem; padding-inline-end: 0.5rem; }
.devices__disclosure { display: grid; flex: 1; min-width: 0; gap: 0.125rem; padding-block: 0.5rem; text-align: start; }
.devices__disclosure::after { content: ''; position: absolute; inset: 0; cursor: pointer; border-radius: var(--md-border-radius-small); }
.devices__disclosure:focus-visible { outline: none; }
.devices__disclosure:focus-visible::after { outline: var(--md-border-width) solid var(--md-focus-ring); }
.devices__name { font-size: 0.9375rem; font-weight: 600; overflow-wrap: anywhere; }
.devices__facts { display: flex; flex-wrap: wrap; column-gap: 0.75rem; }
.devices__blocked { display: flex; align-items: center; gap: 0.375rem; color: var(--md-on-surface); font-size: 0.8125rem; line-height: 1.45; }
.devices__access { display: flex; flex-direction: column; padding-block: 0.25rem 0.5rem; }
.devices__period, .devices__switch { position: relative; display: flex; align-items: center; justify-content: space-between; min-height: 2.75rem; gap: 1rem; }
.devices__switch :deep([data-slot='base'][data-state='unchecked']) {
    padding: 1px;
    background: color-mix(in srgb, var(--md-on-surface) 16%, var(--md-surface));
    border: 1px solid color-mix(in srgb, var(--md-on-surface) 48%, var(--md-surface));
}
.devices__switch > label::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.devices__switch > label { display: flex; flex-direction: column; min-width: 0; }
.devices__label { font-size: 0.875rem; font-weight: 500; }
.devices__agents { display: flex; flex-direction: column; margin: 0.75rem 0; min-width: 0; padding: 0; border: 0; }
.devices__agents legend { margin-bottom: 0.25rem; padding: 0; }
.devices__agents label { display: flex; align-items: center; gap: 0.625rem; min-height: 2.25rem; overflow-wrap: anywhere; font-size: 0.875rem; cursor: pointer; }
.devices__agents label:has(input:disabled) { cursor: default; background: none; box-shadow: none; }
.devices__agents input { width: 1.125rem; height: 1.125rem; flex: none; accent-color: var(--md-primary); }
.devices__confirm { display: flex; flex-direction: column; gap: 0.625rem; font-size: 0.875rem; overflow-wrap: anywhere; }
</style>
