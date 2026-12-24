<script setup lang="ts">
/**
 * Devices the host owner allowed. Only the connector can grant or keep access;
 * this panel asks it, and shows pending until it confirms.
 */
import { computed, ref, useId } from 'vue';
import { relativeTime } from '~~/shared/agents/copy';
import { formatMatchCode, safeQrImage } from '~~/shared/agents/safety';
import type { DeviceScope, PairingInvitation, TrustedDevice } from '~~/shared/agents/types';

const props = defineProps<{
    devices: TrustedDevice[];
    agentName: string;
    agentId: string;
    computerName: string;
    pairing?: PairingInvitation | null;
    /** False until a reviewed remote path ships. */
    remoteAvailable?: boolean;
    remoteEnabled?: boolean;
    busy?: boolean;
    error?: string;
    now?: number;
}>();
const emit = defineEmits<{
    'remove-device': [deviceId: string];
    'start-pairing': [scope: DeviceScope];
    'approve-pairing': [invitationId: string, verificationCode: string];
    'cancel-pairing': [invitationId: string];
    'set-remote': [enabled: boolean];
    'stop-all': [];
}>();

const ids = useId();
const choosingScope = ref(false);
const scope = ref<'chat' | 'approve'>('chat');
const confirmingRemove = ref<string | null>(null);
const active = computed(() => props.devices.filter(device => device.revokedAt === undefined));
/** Nothing to stop until a device could actually get in. */
const canStop = computed(() => Boolean(props.remoteEnabled || active.value.length || props.pairing));
const qr = computed(() => safeQrImage(props.pairing?.qrDataUrl));
const pairingStep = computed(() => {
    const invitation = props.pairing;
    if (!invitation) return null;
    if (invitation.consumed) return 'approved';
    if (invitation.expiresAt <= (props.now ?? Date.now())) return 'expired';
    return invitation.pendingPeer?.proofVerified && invitation.verificationCode ? 'confirm' : 'scan';
});

const scopeLabel = (device: TrustedDevice) => device.scope.approve ? 'Chat and approve' : 'Chat only';

function start() {
    choosingScope.value = false;
    emit('start-pairing', { chat: true, approve: scope.value === 'approve', admin: false });
    scope.value = 'chat';
}
</script>

<template>
    <div class="devices">
        <p v-if="error" role="alert" class="devices__error">{{ error }}</p>

        <ul v-if="active.length" class="devices__list" aria-label="Trusted devices">
            <li v-for="device in active" :key="device.deviceId" class="devices__row">
                <div class="min-w-0 flex-1">
                    <p class="devices__name">{{ device.name }}</p>
                    <p v-if="device.removalPending" class="devices__pending" role="status">Removing…</p>
                    <p v-else class="devices__muted">
                        {{ scopeLabel(device) }} · {{ device.lastUsedAt ? `Used ${relativeTime(device.lastUsedAt, now)}` : 'Never used' }}
                    </p>
                </div>
                <template v-if="!device.removalPending">
                    <div v-if="confirmingRemove === device.deviceId" class="devices__actions">
                        <UButton size="xs" color="error" :disabled="busy"
                            @click="confirmingRemove = null; emit('remove-device', device.deviceId)">Remove</UButton>
                        <UButton size="xs" color="neutral" variant="ghost" @click="confirmingRemove = null">Keep</UButton>
                    </div>
                    <UButton v-else size="xs" color="neutral" variant="ghost" :disabled="busy"
                        :aria-label="`Remove ${device.name}`" @click="confirmingRemove = device.deviceId">Remove</UButton>
                </template>
            </li>
        </ul>

        <div v-if="!remoteAvailable" class="devices__row" data-link-device>
            <span class="devices__name flex-1">Link your device</span>
            <span class="devices__muted">Not available yet</span>
        </div>
        <template v-else>
            <div class="devices__row">
                <span class="devices__name flex-1" :id="`${ids}-remote`">Access from other devices</span>
                <USwitch size="sm" :aria-labelledby="`${ids}-remote`" :model-value="remoteEnabled === true" :disabled="busy"
                    @update:model-value="emit('set-remote', $event)" />
            </div>

            <div v-if="pairingStep === 'scan' && pairing" class="devices__step">
                <p class="devices__muted">Scan this with OR3 on your other device.</p>
                <img v-if="qr" :src="qr" alt="Temporary QR code to link your device" class="devices__qr" />
                <p v-else class="devices__muted" role="status">Preparing the code…</p>
                <UButton size="sm" color="neutral" variant="ghost" @click="emit('cancel-pairing', pairing.invitationId)">Cancel</UButton>
            </div>

            <div v-else-if="pairingStep === 'confirm' && pairing" class="devices__match" role="alertdialog"
                :aria-labelledby="`${ids}-match`">
                <p :id="`${ids}-match`" class="devices__match-question">
                    Let this device message {{ agentName }} on {{ computerName }}? Only continue if you started this on both devices and the code matches.
                </p>
                <p class="devices__code" :aria-label="`Matching code ${formatMatchCode(pairing.verificationCode)}`">{{ formatMatchCode(pairing.verificationCode) }}</p>
                <p class="devices__muted">
                    {{ pairing.pendingPeer?.deviceName }} ·
                    {{ pairing.scope.approve ? 'Chat and approve' : 'Chat only' }}
                </p>
                <div class="devices__actions">
                    <UButton color="primary" :disabled="busy" :loading="busy" data-allow-device
                        @click="emit('approve-pairing', pairing.invitationId, pairing.verificationCode)">Allow this device</UButton>
                    <UButton color="neutral" variant="outline" @click="emit('cancel-pairing', pairing.invitationId)">Cancel</UButton>
                </div>
            </div>

            <div v-else-if="remoteEnabled" class="devices__step">
                <p v-if="pairingStep === 'approved'" class="devices__success" role="status">Device linked.</p>
                <p v-else-if="pairingStep === 'expired'" class="devices__muted" role="status">That code expired. Nothing was added.</p>
                <fieldset v-if="choosingScope" class="devices__scope">
                    <legend class="devices__muted">What can this device do with {{ agentName }}?</legend>
                    <label><input v-model="scope" type="radio" value="chat" :name="`${ids}-scope`" />
                        <span><strong>Chat only</strong> Send and read messages.</span></label>
                    <label><input v-model="scope" type="radio" value="approve" :name="`${ids}-scope`" />
                        <span><strong>Chat and approve</strong> Also allow actions once when asked.</span></label>
                    <div class="devices__actions">
                        <UButton size="sm" color="primary" :disabled="busy" @click="start">Show code</UButton>
                        <UButton size="sm" color="neutral" variant="ghost" @click="choosingScope = false">Cancel</UButton>
                    </div>
                </fieldset>
                <UButton v-else color="neutral" variant="soft" :disabled="busy" data-link-device
                    @click="choosingScope = true">Link your device</UButton>
            </div>
        </template>

        <UButton v-if="canStop" color="error" variant="soft" class="devices__stop-button" data-stop-all
            :disabled="busy" @click="emit('stop-all')">Stop all remote access</UButton>
    </div>
</template>

<style scoped>
.devices { display: flex; flex-direction: column; gap: 0.125rem; color: var(--md-on-surface); }
.devices__muted { margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.devices__error { margin: 0; padding: 0 0.5rem; font-size: 0.8125rem; color: var(--md-error); }
.devices__pending { margin: 0.25rem 0 0; font-size: 0.75rem; color: var(--md-warning); }
.devices__success { margin: 0; font-size: 0.8125rem; color: var(--md-success); }
.devices__list { display: flex; flex-direction: column; gap: 0.125rem; margin: 0; padding: 0; list-style: none; }
.devices__row { display: flex; min-height: 2.75rem; align-items: center; gap: 0.75rem; padding: 0.375rem 0.5rem; }
.devices__name { margin: 0; font-size: 0.875rem; font-weight: 500; overflow-wrap: anywhere; }
.devices__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.devices__step { display: flex; flex-direction: column; align-items: flex-start; gap: 0.5rem; padding: 0.375rem 0.5rem; }
.devices__stop-button { min-height: 2.5rem; margin-top: 0.5rem; justify-content: center; }
.devices__qr { width: 11rem; height: 11rem; border-radius: var(--md-border-radius-small); background: #fff; padding: 0.5rem; image-rendering: pixelated; }
.devices__match { display: flex; width: 100%; flex-direction: column; gap: 0.5rem; padding: 0.875rem; border: 2px solid var(--md-primary); border-radius: var(--md-border-radius-large); }
.devices__match-question { margin: 0; font-size: 0.875rem; }
.devices__code { margin: 0; font-size: 2rem; font-weight: 700; letter-spacing: 0.08em; font-variant-numeric: tabular-nums; }
.devices__scope { display: flex; flex-direction: column; gap: 0.5rem; margin: 0; padding: 0; border: 0; }
.devices__scope label { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.8125rem; }
.devices__scope input { width: 1.125rem; height: 1.125rem; flex: none; accent-color: var(--md-primary); }
.devices__scope strong { display: block; }
</style>
