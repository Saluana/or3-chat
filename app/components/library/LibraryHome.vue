<script setup lang="ts">
import MarketplaceTile from '../marketplace/MarketplaceTile.vue';
import MarketplaceState from '../marketplace/MarketplaceState.vue';
import { pluginName } from '../marketplace/pluginPresentation';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';

import { presentError } from '~~/shared/errors';
/**
 * Dashboard > Library.
 *
 * The signed-in local user's personal marketplace Library: connect this server
 * to the marketplace account, watch a pairing until it is approved, see the
 * narrow authority the linked server holds, and disconnect. Each local user has
 * their own binding; nothing here is shared with another user on this host.
 */
import { computed, ref, watch } from 'vue';
import { useToast } from '#imports';
import { useLibraryLink } from '~/composables/library/useLibraryLink';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { marketplacePluginDeepLink, useMarketplaceAccount } from '~/composables/marketplace/useMarketplace';

interface PurchasedRelease {
    readonly releaseId: string;
    readonly pluginId: string;
    readonly version: string;
    readonly coverageKind: 'update-pass' | 'plus';
    readonly coverageUntil: string;
    readonly acquiredAt: string;
}

interface EntitlementsView {
    readonly configured: boolean;
    readonly linked: boolean;
    readonly plus?: { readonly status: 'active' | 'none' | 'ended'; readonly until: string | null };
    readonly accountId?: string;
    readonly acquired?: readonly PurchasedRelease[];
    readonly acquiredCursor?: string | null;
    readonly pluginCoverageCursor?: string | null;
    readonly pluginCoverage?: readonly {
        readonly pluginId: string;
        readonly until: string;
        readonly status: 'valid' | 'refunded' | 'withdrawn';
    }[];
}

const toast = useToast();
const library = useLibraryLink({ autoLoad: true });
const session = useSessionContext();
const installer = useMarketplaceAccount();
const linkCopied = ref(false);
const purchasesLoading = ref(false);
const purchases = ref<EntitlementsView | null>(null);
const purchasesFailure = ref<string | null>(null);
const pageLoading = ref(false);
const pageFailure = ref<string | null>(null);
const requestedReleaseIds = ref<ReadonlySet<string>>(new Set());
const requestBusy = ref<string | null>(null);
let requestInstallGeneration = 0;
interface AdminInstallRequest {
    readonly id: string;
    readonly buyerUserId: string;
    readonly workspaceId: string;
    readonly accountId: string;
    readonly pluginId: string;
    readonly version: string;
    readonly releaseId: string;
    readonly operationId: string | null;
    readonly operationStatus: string | null;
}
const adminRequests = ref<readonly AdminInstallRequest[]>([]);
const adminRequestsLoading = ref(false);
const adminRequestsFailure = ref<string | null>(null);
let adminRequestsGeneration = 0;
const sessionWorkspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);
let purchasesGeneration = 0;
const purchaseIdentity = computed(() => library.state.value === 'linked' && library.userId.value && library.link.value
    ? JSON.stringify([library.userId.value, library.link.value.id, library.link.value.accountId ?? '', library.link.value.origin])
    : null);

/**
 * The purchases list is a read-only proxy through this server's own credential
 * (task 10.1). It is fetched after the link status so an unlinked user never
 * triggers a marketplace request.
 */
async function loadPurchases(): Promise<void> {
    const identity = purchaseIdentity.value;
    const accountId = library.link.value?.accountId;
    const request = ++purchasesGeneration;
    purchases.value = null;
    purchasesFailure.value = null;
    pageLoading.value = false;
    pageFailure.value = null;
    requestInstallGeneration++;
    requestBusy.value = null;
    requestedReleaseIds.value = new Set();
    if (!identity) {
        purchasesLoading.value = false;
        return;
    }
    purchasesLoading.value = true;
    try {
        const result = await $fetch<EntitlementsView, '/api/plugins/library/entitlements'>('/api/plugins/library/entitlements');
        if (request !== purchasesGeneration) return;
        if (!result.linked || (accountId && result.accountId !== accountId)) {
            purchasesFailure.value = 'The Library link changed. Refresh the account link and try again.';
            return;
        }
        purchases.value = result;
    } catch {
        if (request !== purchasesGeneration) return;
        purchasesFailure.value = 'Your purchases could not be loaded right now.';
    } finally {
        if (request === purchasesGeneration) purchasesLoading.value = false;
    }
}

/** Continue each bounded list without restarting a list that is already complete. */
async function loadMorePurchases(): Promise<void> {
    const current = purchases.value;
    const identity = purchaseIdentity.value;
    const generation = purchasesGeneration;
    if (!current?.linked || !identity || pageLoading.value) return;
    const query = {
        ...(current.acquiredCursor ? { acquiredCursor: current.acquiredCursor } : {}),
        ...(current.pluginCoverageCursor
            ? { pluginCoverageCursor: current.pluginCoverageCursor }
            : {}),
    };
    if (!Object.keys(query).length) return;
    pageLoading.value = true;
    pageFailure.value = null;
    try {
        const result = await $fetch<EntitlementsView, '/api/plugins/library/entitlements'>('/api/plugins/library/entitlements', {
            query,
        });
        if (generation !== purchasesGeneration || identity !== purchaseIdentity.value) return;
        if (!result.linked || result.accountId !== current.accountId) {
            pageFailure.value = 'The Library link changed. Refresh the account link and try again.';
            return;
        }
        const acquired = new Map(
            (current.acquired ?? []).map((release) => [release.releaseId, release]),
        );
        const coverage = new Map(
            (current.pluginCoverage ?? []).map((entry) => [entry.pluginId, entry]),
        );
        if (current.acquiredCursor)
            for (const release of result.acquired ?? []) acquired.set(release.releaseId, release);
        if (current.pluginCoverageCursor)
            for (const entry of result.pluginCoverage ?? []) coverage.set(entry.pluginId, entry);
        purchases.value = {
            ...current,
            plus: result.plus,
            acquired: [...acquired.values()],
            pluginCoverage: [...coverage.values()],
            acquiredCursor: current.acquiredCursor ? result.acquiredCursor : null,
            pluginCoverageCursor: current.pluginCoverageCursor ? result.pluginCoverageCursor : null,
        };
    } catch {
        if (generation === purchasesGeneration && identity === purchaseIdentity.value)
            pageFailure.value = 'More purchases could not be loaded. Try again.';
    } finally {
        if (generation === purchasesGeneration) pageLoading.value = false;
    }
}

watch(purchaseIdentity, () => { void loadPurchases(); }, { flush: 'sync' });
watch([
    library.userId,
    sessionWorkspaceId,
    () => session.data.value?.session?.authorizationRevision,
    () => session.data.value?.session?.role,
], ([next]) => {
    installer.invalidate();
    adminRequestsGeneration++;
    adminRequests.value = [];
    adminRequestsLoading.value = false;
    adminRequestsFailure.value = null;
    if (next) void installer.load();
}, { immediate: typeof window !== 'undefined', flush: 'sync' });
watch(installer.canInstall, (canInstall) => {
    adminRequestsGeneration++;
    adminRequests.value = [];
    if (canInstall) void loadAdminRequests();
}, { flush: 'sync' });

function pluginLink(pluginId: string, version?: string, requestId?: string): string {
    return marketplacePluginDeepLink(window.location.origin, pluginId, version, requestId);
}

async function requestInstall(release: PurchasedRelease): Promise<void> {
    const identity = purchaseIdentity.value;
    if (!identity || requestBusy.value) return;
    const request = ++requestInstallGeneration;
    requestBusy.value = release.releaseId;
    try {
        const result = await $fetch<{ request: { id: string } }, '/api/plugins/library/install-requests'>('/api/plugins/library/install-requests', {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, 'Content-Type': 'application/json' },
            body: { releaseId: release.releaseId, pluginId: release.pluginId, version: release.version },
        });
        if (request !== requestInstallGeneration || identity !== purchaseIdentity.value) return;
        requestedReleaseIds.value = new Set([...requestedReleaseIds.value, release.releaseId]);
        toast.add({ title: 'Install request sent', description: 'An administrator can review your request in the Library.', color: 'success' });
    } catch {
        if (request === requestInstallGeneration && identity === purchaseIdentity.value) toast.add({ title: 'Could not request installation', description: 'Try again or ask an administrator to check this server’s Library.', color: 'warning' });
    } finally {
        if (request === requestInstallGeneration) requestBusy.value = null;
    }
}

async function loadAdminRequests(): Promise<void> {
    if (!installer.canInstall.value) return;
    const request = ++adminRequestsGeneration;
    adminRequestsLoading.value = true;
    adminRequestsFailure.value = null;
    try {
        const result = await $fetch<{ requests: readonly AdminInstallRequest[] }, '/api/admin/plugins/library-install-requests'>('/api/admin/plugins/library-install-requests');
        if (request === adminRequestsGeneration && installer.canInstall.value) adminRequests.value = result.requests;
    } catch {
        if (request === adminRequestsGeneration && installer.canInstall.value) adminRequestsFailure.value = 'Install requests could not be loaded.';
    } finally {
        if (request === adminRequestsGeneration) adminRequestsLoading.value = false;
    }
}

function formatDateTime(value: string): string {
    return new Date(value).toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

const expiryCountdown = computed(() => {
    const pairing = library.pairing.value;
    if (!pairing) return '';
    const remaining = Date.parse(pairing.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return 'expired';
    const minutes = Math.floor(remaining / 60_000);
    const seconds = Math.floor((remaining % 60_000) / 1000);
    return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
});

async function copyVerificationUrl(): Promise<void> {
    const url = library.pairing.value?.verificationUrl;
    if (!url) return;
    try {
        await navigator.clipboard.writeText(url);
        linkCopied.value = true;
        setTimeout(() => {
            linkCopied.value = false;
        }, 2000);
    } catch {
        toast.add({
            title: 'Could not copy',
            description: 'Open the verification link manually instead.',
            color: 'warning',
        });
    }
}

/**
 * Publishers have a display name; everyone else is identified by an opaque
 * marketplace account reference, which is enough to tell two accounts apart.
 */
function accountLabel(link: { account?: string; accountId?: string }): string {
    if (link.account) return link.account;
    if (link.accountId) return `Marketplace account ${link.accountId.slice(-8)}`;
    return 'Marketplace account';
}

function scopeLabel(scope: string): string {
    if (scope === 'library:read') return 'Read this account’s Library';
    if (scope === 'downloads:acquire') return 'Download releases the account is entitled to';
    return scope;
}

const terminalReason = computed(() => {
    const reason = library.status.value?.reason;
    if (reason === 'approval-denied') return 'The approval was denied on the marketplace.';
    if (reason === 'pairing-expired') return 'The comparison code expired before it was approved.';
    if (reason === 'pairing-replaced') return 'A newer connection request replaced this one.';
    if (reason === 'lost-response') {
        return 'We couldn’t finish connecting. Please try again.';
    }
    if (reason === 'marketplace-revocation') return 'The marketplace revoked this link.';
    if (reason === 'account-unavailable') return 'The marketplace account was deleted or restricted.';
    if (reason === 'link-expired') return 'Your connection expired. Connect again to access your purchases.';
    if (reason === 'binding-undecryptable') {
        return 'Your saved connection is no longer available. Connect your account again.';
    }
    if (reason === 'canceled') return 'This pairing attempt was canceled.';
    return 'This link is no longer active.';
});
</script>

<template>
    <section class="dashboard-page-frame [overflow-wrap:anywhere]" aria-label="Marketplace library">
        <p
            v-if="library.state.value === 'unresolved' && (library.loading.value || !library.failure.value)"
            class="mt-6 text-sm text-(--ui-text-muted) or3-loading-delay"
            aria-live="polite"
        >
            Loading your library…
        </p>

        <MarketplaceState v-else-if="!library.status.value && library.failure.value"
            icon="i-lucide-circle-alert" title="Couldn’t load your library" description="Check your connection and try again.">
            <UButton @click="library.load()">Try again</UButton>
        </MarketplaceState>
        <MarketplaceState v-else-if="!library.configured.value"
            icon="i-lucide-library" title="Library isn’t connected"
            description="Your administrator can turn on access to Marketplace purchases.">
            <NuxtLink v-if="installer.canInstall.value" to="/documentation/plugins/library" class="text-sm underline">Administrator setup guide</NuxtLink>
        </MarketplaceState>

        <div
            v-else-if="library.state.value === 'unlinked' || library.state.value === 'denied' || library.state.value === 'expired' || library.state.value === 'lost' || library.state.value === 'revoked'"
            class="space-y-4"
        >
            <div
                v-if="library.state.value !== 'unlinked'"
                class="rounded-xl border border-(--ui-border) bg-(--ui-bg-elevated) p-4 text-sm text-(--ui-text)"
                aria-live="polite"
            >
                <p class="font-medium">
                    {{
                        library.state.value === 'lost'
                            ? 'Reconnect required'
                            : library.state.value === 'revoked'
                              ? 'Link ended'
                              : library.state.value === 'denied'
                                ? 'Approval denied'
                                : 'Pairing expired'
                    }}
                </p>
                <p class="mt-1">{{ terminalReason }}</p>
                <p
                    v-if="library.status.value?.centralRevokePending"
                    class="mt-2 text-xs text-(--ui-text-muted)"
                >
                    Disconnected here. We’ll keep trying to confirm with Marketplace.
                </p>
            </div>

            <MarketplaceState icon="i-lucide-library" title="Access your purchases"
                description="Connect your Marketplace account to download plugins you own. This link is private to you.">
                <UButton :loading="library.busy.value" @click="library.connect()">Connect marketplace account</UButton>
            </MarketplaceState>
        </div>

        <div
            v-else-if="library.state.value === 'pending' && library.pairing.value"
            class="mt-6 rounded-xl border border-(--ui-border) bg-(--ui-bg-elevated) p-6"
            aria-live="polite"
        >
            <h2 class="text-base font-semibold text-(--ui-text-highlighted)">
                Approve the connection on the marketplace
            </h2>
            <p class="mt-1 text-sm text-(--ui-text)">
                Open the verification link, sign in, and confirm that the code
                shown there matches this one.
            </p>

            <p class="mt-4 font-mono text-3xl font-semibold tracking-widest text-(--ui-text-highlighted)">
                {{ library.pairing.value.code }}
            </p>
            <p class="mt-1 text-xs text-(--ui-text-muted)">
                Expires in {{ expiryCountdown }}. Waiting for approval…
            </p>

            <div class="mt-4 flex flex-wrap gap-2">
                <UButton
                    tag="a"
                    :to="library.pairing.value.verificationUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    Open the marketplace
                </UButton>
                <UButton color="neutral" variant="outline" @click="copyVerificationUrl()">
                    {{ linkCopied ? 'Copied' : 'Copy verification link' }}
                </UButton>
                <UButton
                    color="neutral"
                    variant="ghost"
                    :disabled="library.busy.value"
                    @click="library.disconnect()"
                >
                    Cancel
                </UButton>
            </div>
        </div>

        <div
            v-else-if="library.state.value === 'linked' && library.link.value"
            class="space-y-4"
        >
            <div class="library-account">
                <details class="text-sm">
                    <summary class="cursor-pointer font-medium">
                        <UIcon name="i-lucide-circle-check" class="size-5 shrink-0 text-(--ui-success)" />
                        <span class="flex-1"><span class="text-(--ui-text-muted)">Connected</span> · {{ accountLabel(library.link.value) }}</span>
                        <UIcon name="i-lucide-chevron-down" class="account-arrow size-4 shrink-0" />
                    </summary>
                    <p class="mt-3 break-all">{{ library.link.value.label }} · {{ library.link.value.origin }}</p>
                    <dl class="mt-3 grid gap-3 sm:grid-cols-2">
                        <div>
                            <dt class="font-medium text-(--ui-text)">Access</dt>
                            <dd class="text-(--ui-text-muted)">
                                <ul class="list-inside list-disc">
                                    <li v-for="scope in library.link.value.scopes" :key="scope">
                                        {{ scopeLabel(scope) }}
                                    </li>
                                </ul>
                            </dd>
                        </div>
                        <div>
                            <dt class="font-medium text-(--ui-text)">Expires</dt>
                            <dd class="text-(--ui-text-muted)">
                                {{ formatDateTime(library.link.value.expiresAt) }}
                                <span class="block text-xs text-(--ui-text-muted)">
                                    Reconnect after this date.
                                </span>
                            </dd>
                        </div>
                    </dl>
                    <UButton class="mt-3" color="neutral" variant="outline"
                        :loading="library.busy.value" @click="library.disconnect()">Disconnect</UButton>
                </details>

                <p
                    v-if="library.status.value?.notice"
                    class="mt-4 text-xs text-(--ui-text)"
                    aria-live="polite"
                >
                    {{ library.status.value.notice.message }} The link keeps
                    working until the marketplace says otherwise.
                </p>
            </div>

            <div class="library-purchases">
                <h2 class="text-xl font-semibold tracking-tight">Your purchases</h2>

                <p v-if="purchasesLoading" class="or3-loading-delay mt-4 text-sm text-(--ui-text-muted)" aria-live="polite">
                    Loading your purchases…
                </p>
                <p
                    v-else-if="purchasesFailure"
                    class="mt-4 flex flex-wrap items-center gap-3 text-sm text-(--ui-text)"
                    aria-live="polite"
                >
                    <span>{{ purchasesFailure }}</span>
                    <UButton color="neutral" variant="outline" size="sm" @click="loadPurchases()">Try again</UButton>
                </p>
                <template v-else-if="purchases?.linked">
                    <p
                        v-if="purchases.plus?.status === 'active' && purchases.plus.until"
                        class="mt-4 rounded-lg bg-(--ui-bg-elevated) px-4 py-2 text-xs text-(--ui-text-muted)"
                    >
                        Plus is active for this account until
                        {{ formatDateTime(purchases.plus.until) }}.
                    </p>

                    <details v-if="purchases.pluginCoverage?.length" class="mt-5" :open="!purchases.acquired?.length">
                        <summary class="cursor-pointer text-sm font-medium text-(--ui-text-highlighted)">Plugin update coverage</summary>
                        <p class="mt-1 text-xs text-(--ui-text-muted)">Check which versions your purchase covers.</p>
                        <ul class="mt-2 divide-y divide-(--ui-border) border-y border-(--ui-border)">
                            <li v-for="coverage in purchases.pluginCoverage" :key="`${coverage.pluginId}:${coverage.until}:${coverage.status}`" class="flex flex-wrap items-center justify-between gap-2 py-3">
                                <div>
                                    <p class="font-medium text-sm text-(--ui-text-highlighted)">{{ pluginName(coverage.pluginId) }}</p>
                                    <p class="text-xs text-(--ui-text-muted)">
                                        {{ coverage.status === 'valid' ? 'Coverage through' : coverage.status === 'refunded' ? 'Coverage refunded' : 'Coverage withdrawn' }}
                                        {{ formatDateTime(coverage.until) }}
                                    </p>
                                </div>
                                <UButton v-if="installer.canInstall.value" :to="pluginLink(coverage.pluginId)" size="sm" color="neutral" variant="outline">Review releases</UButton>
                            </li>
                        </ul>
                    </details>

                    <ul
                        v-if="purchases.acquired?.length"
                        class="mt-4 divide-y divide-(--ui-border) border-y border-(--ui-border)"
                    >
                        <li
                            v-for="release in purchases.acquired"
                            :key="release.releaseId"
                            class="flex flex-wrap items-center gap-3 py-4"
                        >
                            <MarketplaceTile class="purchase-icon" :plugin-id="release.pluginId" :listing="{ iconName: 'lucide:package' }" />
                            <div class="min-w-0 flex-1 basis-24">
                                <p class="font-semibold tracking-tight">{{ pluginName(release.pluginId) }}</p>
                                <details class="text-xs text-(--ui-text-muted)">
                                    <summary class="cursor-pointer py-1">Version {{ release.version }}</summary>
                                    <p>Acquired {{ formatDateTime(release.acquiredAt) }}</p>
                                    <p>{{ release.coverageKind === 'plus' ? 'Plus coverage' : 'Update pass' }}
                                        until {{ formatDateTime(release.coverageUntil) }}</p>
                                </details>
                            </div>
                            <div>
                                <UButton v-if="installer.canInstall.value" :to="pluginLink(release.pluginId, release.version)" size="sm" color="neutral" variant="outline">Install or restore</UButton>
                                <UButton v-else-if="installer.checked.value" size="sm" color="neutral" variant="outline" :loading="requestBusy === release.releaseId" :disabled="requestedReleaseIds.has(release.releaseId)" @click="requestInstall(release)">{{ requestedReleaseIds.has(release.releaseId) ? 'Request sent' : 'Request installation' }}</UButton>
                            </div>
                        </li>
                    </ul>
                    <p v-else-if="!purchases.pluginCoverage?.length" class="mt-4 text-sm text-(--ui-text-muted)">
                        No marketplace purchases appear for this account yet.
                    </p>
                    <p v-if="pageFailure" class="mt-3 text-sm text-(--ui-text)" aria-live="polite">{{ pageFailure }}</p>
                    <UButton v-if="purchases.acquiredCursor || purchases.pluginCoverageCursor" class="mt-4" size="sm" color="neutral" variant="outline" :loading="pageLoading" :disabled="pageLoading" @click="loadMorePurchases()">Load more purchases</UButton>
                    <p v-if="installer.checked.value && !installer.canInstall.value && (purchases.acquired?.length || purchases.pluginCoverage?.length)" class="mt-3 text-xs text-(--ui-text-muted)">
                        An administrator will review your installation request.
                    </p>
                </template>
                <p v-else class="mt-4 text-sm text-(--ui-text-muted)">
                    Your purchases aren’t available right now.
                </p>
            </div>
        </div>

        <section v-if="installer.canInstall.value && (adminRequests.length || adminRequestsFailure)" class="rounded-xl border border-(--ui-border) p-4" aria-labelledby="library-install-requests-heading">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <h2 id="library-install-requests-heading" class="text-base font-semibold text-(--ui-text-highlighted)">Install requests</h2>
                <UButton size="sm" color="neutral" variant="outline" :loading="adminRequestsLoading" @click="loadAdminRequests()">Refresh requests</UButton>
            </div>
            <p class="mt-1 text-sm text-(--ui-text-muted)">Review each request before installing.</p>
            <p v-if="adminRequestsFailure" class="mt-3 text-sm text-(--ui-text)" aria-live="polite">{{ adminRequestsFailure }}</p>
            <p v-else-if="adminRequestsLoading && !adminRequests.length" class="or3-loading-delay mt-3 text-sm text-(--ui-text-muted)">Loading requests…</p>
            <ul v-else class="mt-3 divide-y divide-(--ui-border) border-y border-(--ui-border)">
                <li v-for="request in adminRequests" :key="request.id" class="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div>
                        <p class="font-medium text-sm text-(--ui-text-highlighted)">{{ pluginName(request.pluginId) }} · {{ request.version }}</p>
                        <details class="text-xs text-(--ui-text-muted)">
                            <summary class="cursor-pointer">Request details</summary>
                            <p>{{ request.pluginId }}</p>
                            <p>Buyer {{ request.buyerUserId }} · workspace {{ request.workspaceId }} · account …{{ request.accountId.slice(-8) }}</p>
                        <p v-if="request.operationId" class="text-xs text-(--ui-text-muted)">Operation {{ request.operationId }} · {{ request.operationStatus }}</p>
                        </details>
                        <p v-if="!request.operationId && sessionWorkspaceId !== request.workspaceId" class="text-xs text-(--ui-text)">Switch to workspace {{ request.workspaceId }} to review this request.</p>
                    </div>
                    <UButton v-if="sessionWorkspaceId === request.workspaceId && request.operationStatus !== 'completed'" :to="pluginLink(request.pluginId, request.version, request.id)" size="sm" color="neutral" variant="outline">{{ request.operationId ? 'Continue review' : 'Review and install' }}</UButton>
                </li>
            </ul>
        </section>

        <p
            v-if="library.failure.value && library.status.value"
            class="mt-4 text-sm text-(--ui-text-error)"
            aria-live="polite"
        >
            {{ presentError(library.failure.value, { fallbackMessage: 'Could not load your Library. Check your connection and try again.' }).message }}
        </p>
    </section>
</template>

<style scoped>
.library-account {
    padding: 12px 18px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--ui-text-highlighted) 4%, var(--ui-bg));
}
.library-account summary {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 32px;
}
.library-account summary::-webkit-details-marker { display: none; }
.library-account details[open] .account-arrow { transform: rotate(180deg); }
.library-purchases { padding-top: 10px; }
.library-purchases :deep(a), .library-purchases :deep(button) {
    border-radius: 999px;
    min-height: 40px;
    padding-inline: 15px;
}
.purchase-icon { --market-tile-size: 42px; }
@container (max-width: 365px) {
    .library-purchases .purchase-icon { display: none; }
}
</style>
