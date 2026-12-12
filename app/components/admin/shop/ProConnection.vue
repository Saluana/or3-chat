<template>
    <section
        v-theme="'admin.shop.pro'"
        aria-labelledby="pro-title"
        class="min-w-0 max-w-2xl space-y-4 text-sm wrap-anywhere"
    >
        <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 id="pro-title" ref="heading" tabindex="-1" class="text-lg font-semibold">OR3 Pro</h2>
            <UButton color="neutral" variant="outline" :aria-disabled="busy" @click="refresh"
                >Refresh status</UButton
            >
        </div>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <p v-if="!connection && busy" role="status">Checking this server…</p>
        <p v-if="connection?.state === 'unconfigured'" class="text-[var(--md-on-surface-variant)]">
            Shop works without Pro. To connect, run Chat on a server with persistent admin storage. Set
            <code>OR3_MARKETPLACE_REGISTRY_ORIGIN</code> to the trusted HTTPS Marketplace origin and
            <code>OR3_LIBRARY_LINK_SECRET</code> to a stable, private key. Restart Chat and refresh
            status.
        </p>
        <template v-if="view">
            <div role="status" aria-atomic="true" class="space-y-2">
                <p v-if="view.link" class="font-medium">
                    {{ view.link.label }} · {{ names[view.link.role] }}
                </p>
                <p>{{ states[view.state] }}</p>
                <p v-if="view.outcome">{{ outcomes[view.outcome] }}</p>
                <p v-if="view.interrupted">
                    Marketplace did not confirm the last check. This page will retry automatically.
                </p>
                <p v-if="view.revokePending">
                    Remote revocation was not confirmed. Ask the payer to check the old connection in
                    Marketplace and revoke it if still active.
                </p>
            </div>
            <UButton
                v-if="view.revokePending"
                color="neutral"
                variant="outline"
                :aria-disabled="busy"
                @click="acknowledge"
                >I verified revocation</UButton
            >
            <div v-if="view.state === 'linked' && view.link" class="space-y-2">
                <p v-if="expiresSoon" class="font-medium">
                    This connection will need pairing again soon unless you use it for a Pro operation.
                </p>
                <p>
                    Connection inactivity deadline
                    <time :datetime="view.link.linkExpiresAt">{{ date(view.link.linkExpiresAt) }}</time
                    >.
                </p>
                <template v-if="view.purchase?.state === 'owned'">
                    <p>
                        OR3 Pro purchased. Updates and priority support
                        {{ view.purchase.support === 'current' ? 'end' : 'ended' }}
                        <time :datetime="view.purchase.includedBefore">{{
                            date(view.purchase.includedBefore)
                        }}</time
                        >.
                    </p>
                    <p>
                        You keep eligible official versions published before that instant, even if you
                        never installed them. The payer can check Marketplace for the optional US$49
                        renewal for 12 months.
                    </p>
                </template>
                <p v-else-if="view.purchase?.state === 'unowned'">
                    No Pro purchase for this site. Pairing does not start a purchase.
                </p>
                <p v-else-if="view.purchase">
                    Purchase status
                    {{ view.purchase.state === 'review' ? 'is under review' : 'is unavailable' }}. Ask
                    the payer to check Marketplace with reference {{ view.purchase.reference }}.
                </p>
            </div>
            <div
                v-if="view.pairing"
                class="space-y-3 rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4"
            >
                <h3 class="font-medium">{{ view.pairing.label }} · {{ names[view.pairing.role] }}</h3>
                <p>
                    Have the payer enter this code in Marketplace. Compare the label and environment
                    before approving. To recover a purchase, choose the existing site and confirm which
                    connection to replace.
                </p>
                <p>
                    <code class="select-all font-mono text-xl tracking-wider">{{
                        view.pairing.code
                    }}</code>
                </p>
                <p>
                    Valid until
                    <time :datetime="view.pairing.expiresAt">{{ date(view.pairing.expiresAt) }}</time
                    >. This page checks automatically.
                </p>
                <div class="flex flex-wrap gap-2">
                    <UButton
                        :to="view.pairing.verificationUrl"
                        aria-label="Open Marketplace in a new tab"
                        external
                        target="_blank"
                        rel="noopener noreferrer"
                        >Open Marketplace ↗</UButton
                    >
                    <UButton color="neutral" variant="outline" :aria-disabled="busy" @click="cancel"
                        >Cancel pairing</UButton
                    >
                </div>
            </div>
            <template v-else>
                <p>
                    To recover a moved or rebuilt server, pair with the existing Marketplace site. You
                    keep purchases and saved versions without buying again.
                </p>
                <form class="space-y-3" @submit.prevent="connect">
                    <div class="grid min-w-0 gap-3 sm:grid-cols-2">
                        <UFormField label="Server label" required>
                            <UInput
                                v-model="label"
                                required
                                maxlength="80"
                                autocomplete="off"
                                placeholder="For example, Team Chat"
                                class="w-full"
                            />
                        </UFormField>
                        <UFormField label="Environment">
                            <USelect v-model="role" :items="environments" class="w-full" />
                        </UFormField>
                    </div>
                    <p v-if="role !== 'production'">
                        Choose an existing production site in Marketplace. This environment can download
                        the same releases.
                    </p>
                    <div class="flex flex-wrap gap-2">
                        <UButton
                            v-theme="'admin.shop.pro.connect'"
                            v-bind="connectProps"
                            type="submit"
                            :disabled="!label.trim()"
                            :aria-disabled="busy"
                        >
                            {{
                                view.link || view.state === 'unreadable'
                                    ? 'Replace connection'
                                    : 'Start pairing'
                            }}
                        </UButton>
                        <UButton
                            v-if="view.link || view.state === 'unreadable'"
                            color="error"
                            variant="outline"
                            :aria-disabled="busy"
                            @click="disconnect"
                            >Disconnect</UButton
                        >
                    </div>
                </form>
            </template>
            <p class="text-[var(--md-on-surface-variant)]">
                Pairing and disconnecting leave installed tools and Shop access unchanged.
                <ULink
                    class="underline"
                    :to="view.marketplaceUrl"
                    external
                    target="_blank"
                    rel="noopener noreferrer"
                    >Manage sites in Marketplace (new tab)</ULink
                >
            </p>
        </template>
    </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { proRoles } from '~~/shared/pro/connection';
import { useProConnection } from '~/composables/admin/useProConnection';
import { useThemeOverrides } from '~/composables/useThemeResolver';

const { connection, view, error, busy, label, role, refresh, connect, disconnect, acknowledge, cancel } =
    useProConnection();
const connectProps = useThemeOverrides({
    component: 'button',
    context: 'admin',
    identifier: 'admin.shop.pro.connect',
    isNuxtUI: true,
});
const names = { production: 'Production', staging: 'Staging', development: 'Development' };
const environments = proRoles.map((value) => ({ value, label: names[value] }));
const states = {
    disconnected: 'This server is disconnected.',
    pairing: 'Waiting for the payer to confirm the code.',
    linked: 'Connected to Marketplace.',
    revoked: 'Marketplace no longer accepts this connection. Pair again to restore access.',
    expired: 'This connection expired after inactivity. Pair again to restore access.',
    offline: 'Cannot verify this connection. Refresh status when Marketplace is available.',
    unreadable:
        'Cannot read this connection. Restore the original key, registry and admin directory, or replace the connection and revoke the old one in Marketplace.',
};
const outcomes = {
    unavailable: 'This code is unavailable. Check Marketplace and start pairing again.',
    expired: 'The code expired. Start pairing again.',
    denied: 'The payer declined this request. Check the details and start again.',
    canceled: 'Pairing was canceled. Check the site and start again.',
    consumed:
        'This code can no longer deliver a connection. Check Marketplace and pair again with the existing site.',
};
const date = (iso: string) => new Date(iso).toUTCString();
const expiresSoon = computed(
    () => view.value?.link && Date.parse(view.value.link.linkExpiresAt) - Date.now() <= 14 * 86_400_000
);
const heading = ref<HTMLElement>();
// Keep keyboard focus in the panel only when its focused control disappears.
watch(
    () => view.value?.state,
    async () => {
        const focused = document.activeElement;
        if (!focused || !heading.value?.parentElement?.parentElement?.contains(focused)) return;
        await nextTick();
        if (!focused.isConnected && document.activeElement === document.body)
            heading.value?.focus({ preventScroll: true });
    }
);
</script>
