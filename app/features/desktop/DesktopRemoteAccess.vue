<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { publicLinkImage } from '~/utils/agents-pair-page';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import type { RemoteServer } from './useRemoteServer';

const props = defineProps<{ remote: RemoteServer; busy: boolean; localCopied: boolean }>();
defineEmits<{ back: []; copyLocal: [] }>();
const { status, summary, ready, enabled, act, pending, error, statusFailed } = props.remote;
const backIcon = useIcon('ui.arrow.left');
const qr = computed(() => ready.value && status.value?.origin ? publicLinkImage(status.value.origin, '') : undefined);
const approval = computed(() => status.value?.approval);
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
    <div class="remote-settings" @keydown.esc.stop.prevent="$emit('back')">
        <div class="flex items-center gap-2">
            <UButton color="neutral" variant="ghost" :icon="backIcon" aria-label="Back to settings" data-remote-back @click="$emit('back')" />
            <h3 class="text-sm font-medium">Remote access</h3>
        </div>
        <p v-if="error || status?.problem" role="alert" class="text-error text-sm">{{ summary }}</p>
        <DashboardListRow v-if="status?.manageUrl && status.state !== 'authorizing' && !approval"
            label="Custom address" description="Manage in your OR3 account in the browser"
            :disabled="busy" @click="remote.manageAddress()" />
        <template v-if="status?.state === 'authorizing'">
            <p role="status" class="dashboard-list-footnote">Finish connecting your OR3 account in the browser.</p>
            <UButton color="neutral" variant="outline" :disabled="busy" @click="act('disable')">Cancel</UButton>
        </template>
        <template v-else-if="status?.state === 'off' || status?.state === 'expired'">
            <p class="dashboard-list-footnote">Use a paid OR3 account to reach this Mac privately. Keep OR3 open and this Mac awake.</p>
            <UButton data-remote-enable :loading="pending === 'enable'" :disabled="busy" @click="act('enable')">
                {{ status.state === 'expired' ? 'Reconnect account' : 'Enable remote access' }}
            </UButton>
        </template>
        <template v-else>
            <div v-if="approval" class="space-y-3" aria-live="polite">
                <p class="text-sm break-words">Allow {{ approval.name }} to use this workspace? Check that both screens show the same code.</p>
                <p class="text-2xl font-semibold tabular-nums tracking-widest">{{ approval.code }}</p>
                <div class="flex gap-2">
                    <UButton :disabled="busy" @click="act('approve', approval.id)">Allow</UButton>
                    <UButton color="neutral" variant="outline" :disabled="busy" @click="act('decline', approval.id)">Decline</UButton>
                </div>
            </div>
            <div v-else-if="qr" class="flex items-center gap-4 flex-wrap">
                <img v-if="status?.pairing" :src="qr.image" :alt="'Scan to open ' + qr.address" class="size-32 rounded-md" />
                <div class="min-w-0 flex-1 space-y-1">
                    <p class="text-sm font-medium break-all">{{ qr.address }}</p>
                    <p class="dashboard-list-footnote">
                        <template v-if="!error && !status?.problem">{{ summary }} · </template>
                        {{ status?.pairing ? 'Scan on your device' : 'This Mac must stay awake' }}
                    </p>
                    <UButton v-if="!status?.pairing" color="neutral" variant="outline" class="mt-2" :disabled="busy" @click="act('pair')">Pair a device</UButton>
                </div>
            </div>
            <p v-else-if="!error && !status?.problem" role="status" class="dashboard-list-footnote">{{ summary }}</p>
            <UButton v-if="error || status?.state === 'unavailable'" color="neutral" variant="outline" :disabled="busy" @click="act()">
                {{ error && !statusFailed ? 'Check status' : 'Try again' }}
            </UButton>
            <template v-if="ready && status?.sharedAvailable">
                <p v-if="inviteFailed" class="text-error text-sm" role="alert">Sharing is on, but invitations didn’t open. Choose Invite people to try again.</p>
                <div v-if="sharing" class="space-y-3">
                    <p class="text-sm">This makes the sign-in page public. Invited people get separate accounts and use their own keys.</p>
                    <div class="flex gap-2">
                        <UButton data-confirm-share :disabled="busy" @click="share">Enable sharing</UButton>
                        <UButton color="neutral" variant="ghost" :disabled="busy" @click="sharing = false">Cancel</UButton>
                    </div>
                </div>
                <DashboardListRow v-else label="Invite people" :disabled="busy" data-remote-invite
                    @click="status.mode === 'shared' ? invite() : sharing = true" />
            </template>
            <DashboardListRow v-if="status?.mode === 'shared'" data-remote-private label="Make private" description="Disconnect members and cancel invitations" :disabled="busy" @click="act('private')" />
            <template v-if="enabled">
                <DashboardListRow v-for="device in status?.devices" :key="device.id" static :label="device.name">
                    <template #trailing>
                        <UButton v-if="approving !== device.id" color="neutral" variant="ghost" :disabled="busy" :aria-label="'Remove ' + device.name" @click="approving = device.id">Remove</UButton>
                        <template v-else>
                            <UButton color="error" variant="soft" :disabled="busy" @click="act('revoke', device.id)">Remove device</UButton>
                            <UButton color="neutral" variant="ghost" :disabled="busy" @click="approving = ''">Cancel</UButton>
                        </template>
                    </template>
                </DashboardListRow>
                <DashboardListRow static label="Keep awake on power" description="While OR3 is open and the lid is up">
                    <template #trailing>
                        <USwitch aria-label="Keep awake on power" :model-value="status?.keepAwake" :disabled="busy" @update:model-value="act($event ? 'keepAwake' : 'allowSleep')" />
                    </template>
                </DashboardListRow>
                <DashboardListRow label="Copy local URL" :disabled="busy" @click="$emit('copyLocal')">
                    <template #trailing><span aria-hidden="true" class="dashboard-list-value">{{ localCopied ? 'Copied' : '' }}</span></template>
                </DashboardListRow>
                <DashboardListRow danger label="Turn off remote access" description="Disconnect all remote devices" :disabled="busy" @click="act('disable')"><template #trailing><span /></template></DashboardListRow>
            </template>
        </template>
    </div>
</template>

<style scoped>
.remote-settings { display: grid; gap: .75rem; padding: .75rem var(--dashboard-row-inset, 1rem) 1rem; }
.remote-settings > button:not(.dashboard-list-row) { justify-self: start; }
.remote-settings .dashboard-list-footnote { margin: 0; padding: 0; }
.remote-settings .dashboard-list-row { --dashboard-row-inset: 0px; --action-indent: 0px; }
</style>
