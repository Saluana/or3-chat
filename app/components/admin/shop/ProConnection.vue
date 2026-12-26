<template>
    <section
        v-theme="'admin.shop.pro'"
        aria-labelledby="pro-title"
        class="min-w-0 max-w-3xl space-y-4 text-sm wrap-anywhere"
    >
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
                <h2 id="pro-title" ref="heading" tabindex="-1" class="text-xl font-semibold">
                    {{ view?.link?.label ?? 'OR3 Pro' }}
                </h2>
                <div
                    v-if="view?.link"
                    class="flex flex-wrap items-center gap-2 text-xs text-[var(--md-on-surface-variant)]"
                >
                    OR3 Pro · {{ names[view.link.role] }}
                    <span v-if="view.state === 'linked'" class="inline-flex items-center gap-1.5"
                        ><span class="size-2 rounded-full bg-success"></span>Connected</span
                    >
                </div>
            </div>
            <UButton color="neutral" variant="ghost" size="sm" :aria-disabled="busy" @click="refresh"
                >Refresh status</UButton
            >
        </div>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <p v-if="!connection && busy" role="status" class="or3-loading-delay">Checking this server…</p>
        <p v-if="connection?.state === 'unconfigured'" class="text-[var(--md-on-surface-variant)]">
            Shop works without Pro. To connect, run Chat on a server with persistent admin storage. Set
            <code>OR3_MARKETPLACE_REGISTRY_ORIGIN</code> to the trusted HTTPS Marketplace origin and
            <code>OR3_LIBRARY_LINK_SECRET</code> to a stable, private key. Restart Chat and refresh
            status.
        </p>
        <template v-if="view">
            <p v-if="view.state === 'disconnected' || view.purchase?.state === 'unowned'">
                US$149 once for one self-hosted production site includes 12 months of updates and
                priority support. An extra 12 months costs US$49. Renewal is manual. You manage and pay
                for hosting, backups, recovery and outside services such as AI models.
            </p>
            <div
                v-if="view.state !== 'linked' || view.outcome || view.interrupted || view.revokePending"
                role="status"
                aria-atomic="true"
                class="space-y-2"
            >
                <p v-if="view.state !== 'linked'">{{ states[view.state] }}</p>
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
                <p v-if="expiresSoon" class="text-warning" role="status">
                    Without further Pro activity, this server will need pairing again soon. The
                    connection expires
                    <time :datetime="view.link.linkExpiresAt" :title="exact(view.link.linkExpiresAt)">{{
                        date(view.link.linkExpiresAt)
                    }}</time
                    >.
                </p>
                <template v-if="view.purchase?.state === 'owned'">
                    <div
                        class="space-y-1 rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] p-3"
                    >
                        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <p
                                class="font-semibold"
                                :class="{ 'text-warning': endingSoon }"
                                role="status"
                            >
                                Updates and priority support
                                {{
                                    scheduled
                                        ? 'are scheduled. The final paid period ends on'
                                        : view.purchase.support === 'ended'
                                          ? 'ended'
                                          : endingSoon
                                            ? 'end soon on'
                                            : 'end on'
                                }}
                                <time
                                    :datetime="view.purchase.includedBefore"
                                    :title="exact(view.purchase.includedBefore)"
                                    >{{ exact(view.purchase.includedBefore) }}</time
                                >
                            </p>
                            <ULink
                                class="underline"
                                :to="siteUrl"
                                external
                                target="_blank"
                                rel="noopener noreferrer"
                                >{{ scheduled ? 'View service dates' : 'Review renewal' }} ↗<span class="sr-only">
                                    for {{ view.link.label }} in a new tab</span
                                ></ULink
                            >
                        </div>
                        <p v-if="scheduled" class="text-[var(--md-on-surface-variant)]">
                            Your next period is already paid for. Check Orders and receipts in Marketplace
                            for exact service dates. Until then, Included versions shows releases covered
                            by earlier valid purchases. Use Previously saved to review saved versions.
                        </p>
                        <p v-else class="text-[var(--md-on-surface-variant)]">
                            You keep eligible versions published before then, even if never installed,
                            and can renew for another 12 months for US$49 if you choose.
                        </p>
                    </div>
                    <details class="border-b border-[var(--md-outline-variant)] pb-2">
                        <summary class="cursor-pointer py-2 font-medium">
                            Coverage, backups and recovery
                        </summary>
                        <div class="space-y-2 pb-2 text-[var(--md-on-surface-variant)]">
                            <p v-if="!scheduled">
                                The exact cutoff is {{ exact(view.purchase.includedBefore) }}. Pro covers
                                versions published at or after that time only with renewed coverage or an
                                eligible critical fix. Renewal adds 12 months with no automatic charges.
                            </p>
                            <p>
                                Back up your database, files, plugin packages and server configuration
                                before changing versions. Keep the encryption key stored securely. A
                                saved version does not restore data.
                            </p>
                            <p>
                                After a move or rebuild, pair with the existing site and open Previously
                                saved to review and reinstall a version. Restore compatible data from
                                your backup.
                            </p>
                            <p>
                                Find public releases in
                                <ULink class="underline" to="/admin/shop/plugins">Shop → Plugins</ULink>
                                and personal purchases in your
                                <ULink class="underline" to="/chat?dashboard=library"
                                    >Marketplace Library</ULink
                                >.
                            </p>
                        </div>
                    </details>
                </template>
                <p v-else-if="view.purchase?.state === 'unowned'">
                    No Pro purchase for this site. Pairing does not start a purchase.
                    <ULink
                        class="underline"
                        :to="siteUrl"
                        external
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Review the purchase in Marketplace (new tab)
                    </ULink>
                </p>
                <p v-else-if="view.purchase">
                    Purchase status
                    {{ view.purchase.state === 'review' ? 'is under review' : 'is unavailable' }}. Ask
                    the payer to check Marketplace with reference {{ view.purchase.reference }}.
                </p>
                <ProVersions
                    v-if="view.purchase"
                    :key="[
                        view.link.siteId,
                        view.link.role,
                        view.purchase.state,
                        view.purchase.state === 'owned' ? view.purchase.includedBefore : '',
                        view.revision,
                    ].join('/')"
                    :link="view.link"
                    :purchase="view.purchase"
                />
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
            <details v-else :key="view.state" :open="view.state !== 'linked'" class="space-y-3">
                <summary class="cursor-pointer py-2 font-medium">
                    {{ view.link ? 'Manage connection' : 'Connect this server' }}
                </summary>
                <p v-if="view.link && view.state === 'linked'">
                    If inactive, this connection expires
                    <time :datetime="view.link.linkExpiresAt" :title="exact(view.link.linkExpiresAt)">{{
                        date(view.link.linkExpiresAt)
                    }}</time
                    >. Pair again to reconnect.
                </p>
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
            </details>
        </template>
    </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import ProVersions from './ProVersions.vue';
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
const names = {
    production: 'Production',
    staging: 'Staging',
    development: 'Development',
};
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
const date = (iso: string) =>
    new Date(iso).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    });
const exact = (iso: string) =>
    new Date(iso)
        .toISOString()
        .replace('T', ' ')
        .replace(/(?:\.000)?Z$/, ' UTC');
const siteUrl = computed(() => {
    const current = view.value;
    return current?.link
        ? current.marketplaceUrl + '?site=' + encodeURIComponent(current.link.siteId)
        : current?.marketplaceUrl;
});
// Chat receives no service ranges. Use the clock only for display, never for access.
const scheduled = computed(() => {
    const purchase = view.value?.purchase;
    return (
        purchase?.state === 'owned' &&
        purchase.support === 'ended' &&
        Date.parse(purchase.includedBefore) > Date.now()
    );
});
const endingSoon = computed(() => {
    const purchase = view.value?.purchase;
    return (
        purchase?.state === 'owned' &&
        purchase.support === 'current' &&
        Date.parse(purchase.includedBefore) - Date.now() <= 14 * 86_400_000
    );
});
const expiresSoon = computed(
    () => view.value?.link && Date.parse(view.value.link.linkExpiresAt) - Date.now() <= 14 * 86_400_000
);
const heading = ref<HTMLElement>();
// Keep keyboard focus in the panel only when its focused control disappears.
watch(
    () => [view.value?.state, view.value?.purchase?.state, view.value?.link?.siteId],
    async () => {
        const focused = document.activeElement;
        if (!focused || !heading.value?.closest('section')?.contains(focused)) return;
        await nextTick();
        if (!focused.isConnected && document.activeElement === document.body)
            heading.value?.focus({ preventScroll: true });
    }
);
</script>
