<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { publicLinkImage } from '~/utils/agents-pair-page';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import type { RemoteServer } from './useRemoteServer';

const props = defineProps<{
    remote: RemoteServer; busy: boolean;
    localCopying: boolean; localCopied: boolean; localCopyError: string; remoteCopied: boolean;
}>();
defineEmits<{ back: []; copyLocal: []; copyRemote: [] }>();
const { status, summary, ready, enabled, act, pending, linking, error, statusFailed } = props.remote;
const backIcon = useIcon('ui.arrow.left');
const copyIcon = useIcon('ui.copy');
const checkIcon = useIcon('ui.check');
const loadingIcon = useIcon('ui.loading');
const origin = computed(() => ready.value ? status.value?.origin : undefined);
const qr = computed(() => origin.value ? publicLinkImage(origin.value, '') : undefined);
const approval = computed(() => status.value?.approval);
const devices = computed(() => {
    const paired = status.value?.devices ?? [];
    return paired.map(device => {
        const duplicate = paired.some(other => other.id !== device.id && other.name === device.name);
        const address = duplicate ? device.hostname : undefined;
        const removeLabel = address ? `Remove ${device.name} from ${address}` : `Remove ${device.name}`;
        return { ...device, address, removeLabel };
    });
});
const sharing = ref(false);
const inviteFailed = ref(false);
const approving = ref('');
watch(() => status.value?.mode, () => { sharing.value = inviteFailed.value = false; });
async function invite() {
    inviteFailed.value = false;
    inviteFailed.value = !await act('invite');
}
async function share() {
    const next = await act('shared');
    if (next?.mode === 'shared' && next.state === 'ready') await invite();
}
</script>

<template>
    <div class="remote-settings flex min-w-0 flex-col gap-5" @keydown.esc.stop.prevent="$emit('back')">
        <div class="flex items-center gap-2">
            <UButton color="neutral" variant="ghost" square :icon="backIcon" aria-label="Back to settings" data-remote-back @click="$emit('back')" />
            <h2 class="text-lg font-semibold">Remote access</h2>
        </div>
        <section class="dashboard-list-group" aria-label="Connection">
            <div class="dashboard-list">
                <DashboardListRow v-if="status?.state === 'authorizing'" static label="Finish connecting"
                    description="Continue in your browser to link your OR3 account." role="status">
                    <template #trailing>
                        <UButton color="neutral" variant="outline" :loading="pending === 'disable'" :disabled="busy" @click="act('disable')">Cancel</UButton>
                    </template>
                </DashboardListRow>
                <div v-else-if="status?.state === 'off' || status?.state === 'expired'" class="grid justify-items-start gap-3 p-4">
                    <p class="text-sm">Use a paid OR3 account to reach this Mac privately. Keep OR3 open and this Mac awake.</p>
                    <UButton data-remote-enable :loading="pending === 'enable'" :disabled="busy" @click="act('enable')">
                        {{ status.state === 'expired' ? 'Reconnect account' : 'Enable remote access' }}
                    </UButton>
                </div>
                <DashboardListRow v-else-if="qr" static :label="qr.address"
                    :description="status?.mode === 'shared' ? 'Shared · Members sign in with their own accounts' : 'Private · Only your paired devices'">
                    <template #trailing>
                        <UButton data-copy-remote color="neutral" variant="outline" :icon="remoteCopied ? checkIcon : copyIcon"
                            :loading="pending === 'copy'" :disabled="busy" aria-label="Copy remote link" @click="$emit('copyRemote')">
                            {{ pending === 'copy' ? 'Copying…' : remoteCopied ? 'Copied' : 'Copy remote link' }}
                        </UButton>
                    </template>
                </DashboardListRow>
                <DashboardListRow v-else static :label="error || status?.problem ? 'Connection unavailable' : summary" role="status">
                    <template #trailing>
                        <UIcon v-if="!error && (!status || status.state === 'connecting')" :name="loadingIcon" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
                    </template>
                </DashboardListRow>
                <DashboardListRow v-if="status?.manageUrl && status.state !== 'authorizing' && !approval"
                    label="Custom address" description="Manage in your OR3 account" :disabled="busy" @click="remote.manageAddress()" />
            </div>
            <p v-if="error || status?.problem" role="alert" class="dashboard-list-footnote text-error">{{ summary }}</p>
            <UButton v-if="(error || status?.state === 'unavailable') && status?.state !== 'authorizing'"
                color="neutral" variant="outline" class="self-start" :loading="pending === 'status' || pending === 'disable'" :disabled="busy"
                @click="act(status?.state === 'unavailable' && !statusFailed ? 'disable' : 'status')">
                {{ error && !statusFailed ? 'Check status' : 'Try again' }}
            </UButton>
        </section>
        <section v-if="enabled && (qr || approval || status?.devices.length)" class="dashboard-list-group" aria-label="Your devices">
            <h3 class="dashboard-list-heading">Your devices</h3>
            <div class="dashboard-list" aria-live="polite">
                <DashboardListRow v-if="linking && !linking.delayed" static :label="'Pairing ' + linking.name + '…'" role="status">
                    <template #trailing>
                        <UIcon :name="loadingIcon" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
                    </template>
                </DashboardListRow>
                <div v-else-if="approval && !linking" class="dashboard-list-row flex-col items-start!">
                    <p class="text-sm">Allow {{ approval.name }} to use this workspace? Check that both screens show the same code.</p>
                    <p class="text-2xl font-semibold tabular-nums tracking-widest">{{ approval.code }}</p>
                    <div class="flex gap-2">
                        <UButton :loading="pending === 'approve'" :disabled="busy" @click="act('approve', approval.id)">Allow</UButton>
                        <UButton color="neutral" variant="outline" :loading="pending === 'decline'" :disabled="busy" @click="act('decline', approval.id)">Decline</UButton>
                    </div>
                </div>
                <div v-else-if="qr && status?.pairing && !linking" class="dashboard-list-row flex-wrap">
                    <img :src="qr.image" :alt="'Scan to open ' + qr.address" class="size-32 rounded-md" />
                    <div class="min-w-36 flex-1">
                        <p class="dashboard-list-label">Scan to pair a device</p>
                        <p class="dashboard-list-description">Open the link on your device and check the code here.</p>
                    </div>
                </div>
                <DashboardListRow v-else-if="qr" icon-token="glyph.smartphone" label="Pair a device"
                    :description="pending === 'pair' ? 'Preparing QR code…' : linking?.delayed ? 'Pairing hasn’t finished. Check the other device or try again.' : 'Show a QR code'"
                    :disabled="busy" @click="act('pair')" />
                <DashboardListRow v-for="device in devices" :key="device.id" static :label="device.name" :description="device.address">
                    <template #trailing>
                        <UButton v-if="approving !== device.id" color="neutral" variant="ghost" :disabled="busy" :aria-label="device.removeLabel" @click="approving = device.id">Remove</UButton>
                        <div v-else class="flex flex-wrap justify-end gap-1">
                            <UButton color="error" variant="soft" :loading="pending === 'revoke'" :disabled="busy" :aria-label="device.removeLabel" @click="act('revoke', device.id)">Remove device</UButton>
                            <UButton color="neutral" variant="ghost" :disabled="busy" @click="approving = ''">Cancel</UButton>
                        </div>
                    </template>
                </DashboardListRow>
            </div>
        </section>
        <section v-if="(ready && status?.sharedAvailable) || status?.mode === 'shared'" class="dashboard-list-group" aria-label="Sharing">
            <h3 class="dashboard-list-heading">Sharing</h3>
            <div class="dashboard-list">
                <template v-if="ready && status?.sharedAvailable">
                    <div v-if="sharing" class="dashboard-list-row flex-col items-start!">
                        <p class="text-sm">This makes the sign-in page public. Invited people get separate accounts and use their own keys.</p>
                        <div class="flex gap-2">
                            <UButton data-confirm-share :loading="pending === 'shared'" :disabled="busy" @click="share">Enable sharing</UButton>
                            <UButton color="neutral" variant="ghost" :disabled="busy" @click="sharing = false">Cancel</UButton>
                        </div>
                    </div>
                    <DashboardListRow v-else :label="pending === 'invite' ? 'Opening invitations…' : 'Invite people'" :disabled="busy" data-remote-invite
                        @click="status.mode === 'shared' ? invite() : sharing = true" />
                </template>
                <DashboardListRow v-if="status?.mode === 'shared'" data-remote-private :label="pending === 'private' ? 'Making private…' : 'Make private'"
                    description="Disconnect members and cancel invitations" :disabled="busy" @click="act('private')" />
            </div>
            <p v-if="inviteFailed" class="dashboard-list-footnote text-error" role="alert">Sharing is on, but invitations didn’t open. Choose Invite people to try again.</p>
        </section>
        <section v-if="enabled" class="dashboard-list-group" aria-label="This Mac">
            <h3 class="dashboard-list-heading">This Mac</h3>
            <div class="dashboard-list">
                <DashboardListRow static label="Keep awake on power" description="While OR3 is open and the lid is up">
                    <template #trailing>
                        <USwitch aria-label="Keep awake on power" :model-value="status?.keepAwake" :loading="pending === 'keepAwake' || pending === 'allowSleep'"
                            :disabled="busy" @update:model-value="act($event ? 'keepAwake' : 'allowSleep')" />
                    </template>
                </DashboardListRow>
                <DashboardListRow label="Copy local URL" :disabled="busy" @click="$emit('copyLocal')">
                    <span v-if="localCopyError" role="alert" class="text-sm text-error">{{ localCopyError }}</span>
                    <template #trailing>
                        <span aria-hidden="true" class="dashboard-list-value flex items-center gap-2">
                            {{ localCopying ? 'Copying…' : localCopied ? 'Copied' : '' }}
                            <UIcon :name="localCopying ? loadingIcon : localCopied ? checkIcon : copyIcon" class="size-4 shrink-0"
                                :class="{ 'motion-safe:animate-spin': localCopying }" />
                        </span>
                    </template>
                </DashboardListRow>
                <DashboardListRow danger :label="pending === 'disable' ? 'Turning off remote access…' : 'Turn off remote access'"
                    description="Disconnect all remote devices" :disabled="busy" @click="act('disable')"><template #trailing><span /></template></DashboardListRow>
            </div>
        </section>
    </div>
</template>

<style scoped>
.remote-settings { container-type: inline-size; }
@container (max-width: 25rem) {
    .remote-settings :deep(.dashboard-list-row:has([data-copy-remote])) {
        flex-direction: column;
        align-items: flex-start;
        gap: 8px;
    }
}
</style>
