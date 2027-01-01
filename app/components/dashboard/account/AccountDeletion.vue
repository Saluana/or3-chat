<template>
    <section class="account-removal grid min-w-0 gap-4 text-sm" aria-label="Account deletion">
        <div ref="identity" tabindex="-1" class="flex min-w-0 items-center gap-3 outline-none">
            <span class="dashboard-list-icon" aria-hidden="true">
                <AppIcon icon-token="sidebar.user" class="size-5" />
            </span>
            <div class="min-w-0">
                <p class="dashboard-list-description">Signed in as</p>
                <p class="dashboard-list-label"><bdi>{{ accountLabel }}</bdi></p>
            </div>
        </div>

        <template v-if="!review">
            <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
            <p v-else role="status" class="flex items-center gap-2 text-muted">
                <span class="or3-loading-delay inline-flex items-center gap-2">
                    <AppIcon icon-token="ui.loading" aria-hidden="true" class="size-4 motion-safe:animate-spin" />
                    Checking your account…
                </span>
            </p>
            <div class="deletion-actions">
                <UButton type="button" color="neutral" variant="ghost" @click="cancel">Cancel</UButton>
                <UButton v-if="error" type="button" :disabled="disabled || busy" @click="preview">Review again</UButton>
            </div>
        </template>

        <template v-else-if="!confirming">
            <ul class="impact-list" aria-label="What will change">
                <li>
                    <AppIcon icon-token="ui.logout" aria-hidden="true" />
                    <p><strong>Access ends immediately.</strong> Signing out may clear cached files and unsynced edits on this device.</p>
                </li>
                <li v-if="review.personalCount">
                    <AppIcon icon-token="sidebar.folder" aria-hidden="true" />
                    <p><strong>{{ review.personalCount }} personal {{ review.personalCount === 1 ? 'workspace' : 'workspaces' }}</strong>
                        will be deleted, including stored files and Trash.</p>
                </li>
                <li v-if="review.membershipCount">
                    <AppIcon icon-token="dashboard.workspaces" aria-hidden="true" />
                    <p>You’ll leave <strong>{{ review.membershipCount }} shared {{ review.membershipCount === 1 ? 'workspace' : 'workspaces' }}</strong>.
                        Files stay with the team. An existing co-owner takes over if needed.</p>
                </li>
                <li v-if="review.sharedCount">
                    <AppIcon icon-token="ui.shield" aria-hidden="true" />
                    <p>{{ review.sharedCount }} shared {{ review.sharedCount === 1 ? 'workspace stays' : 'workspaces stay' }} protected pending ownership review.</p>
                </li>
                <li v-if="review.billingEnabled">
                    <AppIcon icon-token="glyph.credit-card" aria-hidden="true" />
                    <p>If you subscribe to Cloud, <strong>your plan won’t renew.</strong> This won’t issue a refund.</p>
                </li>
                <li>
                    <AppIcon icon-token="ui.clock" aria-hidden="true" />
                    <p>Deletion runs in the background. Backups, required records, exports and copies on other devices may remain.</p>
                </li>
            </ul>
            <p class="flex items-center gap-3">
                <AppIcon icon-token="ui.download" class="size-5 text-muted" aria-hidden="true" />
                <button v-if="openBackup" type="button" class="cursor-pointer py-1 text-left font-medium underline underline-offset-4"
                    @click="openBackup()">Export your workspaces first</button>
                <span v-else>Save a copy of anything you want to keep first.</span>
            </p>
            <div class="deletion-actions">
                <UButton type="button" color="neutral" variant="ghost" @click="cancel">Cancel</UButton>
                <UButton type="button" :disabled="disabled || busy" @click="proceed">Continue</UButton>
            </div>
        </template>

        <form v-else class="grid min-w-0 gap-5" @submit.prevent="submit">
            <p class="border-t border-default pt-4 leading-relaxed">
                <strong class="font-semibold">This can’t be undone.</strong>
                You’ll lose access immediately. Your OR3 account and all personal workspaces will be permanently deleted.
            </p>
            <UFormField v-if="review.providerId !== 'clerk'" label="Current password" name="current-password">
                <UInput v-model="password" type="password" class="w-full" aria-label="Current password" required
                    autocomplete="current-password" :maxlength="512" :disabled="busy" />
            </UFormField>
            <p v-else class="text-muted">A recent sign-in is required. If yours expired, sign out and sign in again.</p>
            <UFormField label="Confirmation phrase" name="confirmation-phrase">
                <template #label>Type <strong id="deletion-phrase" class="select-all font-mono font-semibold">{{ exactPhrase }}</strong> to confirm</template>
                <UInput v-model="phrase" class="w-full" aria-label="Confirmation phrase" aria-describedby="deletion-phrase" autocomplete="off"
                    autocorrect="off" autocapitalize="off" :spellcheck="false" required :disabled="busy" />
            </UFormField>
            <div class="deletion-actions">
                <UButton type="button" color="neutral" variant="ghost" :disabled="busy" @click="cancel">Cancel</UButton>
                <UButton v-bind="danger" type="submit" :disabled="!ready" :loading="busy">Permanently delete account</UButton>
            </div>
        </form>
    </section>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useNuxtApp } from 'nuxt/app';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { clearClientWorkspaceSession, useSessionContext } from '~/composables/auth/useSessionContext';
import { invalidateOfflineWorkspace, useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { cleanupConfirmedLogout } from '~/utils/logout-cleanup';
import { parseAccountReceipt, rememberAccountReceipt, useAccountReceipt } from '~/utils/account-deletion-receipt';

type Review = {
    confirmation: string;
    expiresAt: number;
    providerId: 'clerk' | 'basic-auth' | 'supabase';
    personalCount: number;
    sharedCount: number;
    membershipCount: number;
    billingEnabled: boolean;
};

const props = defineProps<{
    accountId: string;
    disabled: boolean;
    notifySignedOut: () => void;
    openBackup?: () => void;
}>();
const emit = defineEmits<{ cancel: []; step: [value: 'review' | 'confirm'] }>();
const app = useNuxtApp();
const session = useSessionContext({ autoLoad: false });
const offline = useOfflineWorkspace();
const receipt = useAccountReceipt();
// Avoid instantiating the entire generated Nitro route map for these two
// dynamic mutations. Each caller validates the response before using it.
const accountFetch = $fetch as unknown as <T>(path: string, options: {
    method?: 'POST';
    body?: Record<string, string>;
    headers?: Record<string, string>;
    retry: 0;
}) => Promise<T>;
const confirming = ref(false);
const busy = ref(false);
const review = ref<Review | null>(null);
const identity = ref<HTMLElement>();
const error = ref('');
const password = ref('');
const phrase = ref('');
const exactPhrase = 'DELETE MY ACCOUNT';
const theme = useThemeOverrides({ component: 'button', context: 'dashboard', identifier: 'dashboard.account.delete', isNuxtUI: true });
const danger = computed(() => ({ size: 'sm' as const, ...theme.value, color: 'error' as const }));
const owner = props.accountId;
const accountLabel = computed(() => {
    const user = session.data.value?.session?.user;
    return user?.id === owner ? user.email?.trim() || user.displayName?.trim() || owner : owner;
});
let disposed = false;
let expiry: ReturnType<typeof setTimeout> | undefined;
const current = () => !disposed && session.data.value?.session?.authenticated &&
    session.data.value.session.user?.id === owner && props.accountId === owner;
const ready = computed(() => confirming.value && current() && !props.disabled && !busy.value && review.value &&
    phrase.value === exactPhrase && (review.value.providerId === 'clerk' || password.value.length > 0));

onMounted(() => {
    emit('step', 'review');
    void preview();
});
onBeforeUnmount(() => { disposed = true; reset(); });

function setStep(confirm: boolean) {
    confirming.value = confirm;
    password.value = phrase.value = '';
    emit('step', confirm ? 'confirm' : 'review');
    void nextTick(() => identity.value?.focus());
}

function proceed() {
    if (!current() || props.disabled || busy.value || !review.value) return;
    if (review.value.expiresAt <= Date.now()) return expire();
    setStep(true);
}

function cancel() {
    if (busy.value && confirming.value) return;
    reset();
    emit('cancel');
}

function back() {
    if (!confirming.value) return cancel();
    if (!busy.value) setStep(false);
}
defineExpose({ back });

function reset() {
    clearTimeout(expiry);
    error.value = password.value = phrase.value = '';
    review.value = null;
    if (!disposed && confirming.value) setStep(false);
}

function request<T>(action: 'preview' | 'confirm', body: Record<string, string>) {
    const path = action === 'preview' ? '/api/account/deletion/preview' : '/api/account/deletion/confirm';
    return accountFetch<T>(path, {
        method: 'POST', body, retry: 0, headers: { 'x-or3-cloud-intent': 'mutation', 'x-or3-account-id': owner },
    });
}

function expire() {
    reset();
    error.value = 'Confirmation expired. Review your account again.';
}

function explainFailure(cause: unknown, fallback: string) {
    const response = cause as {
        statusCode?: number;
        data?: { statusCode?: number; data?: { code?: string } };
    } | null;
    switch (response?.data?.data?.code) {
        case 'REAUTH_REQUIRED':
            return 'Verify your identity again. Check your password or sign out and sign back in, then review the request again.';
        case 'BOOTSTRAP_ACCOUNT':
            return 'Ask your administrator to remove the bootstrap login setting for this account before trying again.';
        case 'OWNERSHIP_TRANSFER_REQUIRED':
            return 'Transfer ownership of your shared workspaces before deleting your account. Ask your administrator or support to help with the transfer, then review deletion again.';
        case 'CONNECT_PROVISIONING':
            return 'Wait for OR3 Connect to finish setting up your device, then review deletion again. If setup stalls, contact support.';
    }
    if ((response?.statusCode ?? response?.data?.statusCode) === 429) {
        return 'Too many attempts. Wait five minutes, then review deletion again.';
    }
    return fallback;
}

async function preview() {
    if (!current() || busy.value || props.disabled) return;
    busy.value = true;
    reset();
    try {
        const value = await request<Review>('preview', {});
        if (!current()) return;
        if (!value?.confirmation || !['basic-auth', 'clerk', 'supabase'].includes(value.providerId) ||
            ![value.personalCount, value.sharedCount, value.membershipCount].every(n => Number.isSafeInteger(n) && n >= 0) ||
            !Number.isSafeInteger(value.expiresAt) || typeof value.billingEnabled !== 'boolean') throw new Error();
        if (value.expiresAt <= Date.now()) return expire();
        review.value = value;
        expiry = setTimeout(expire, value.expiresAt - Date.now());
        await nextTick();
        identity.value?.focus();
    } catch (cause) {
        if (current()) error.value = explainFailure(cause, 'Unable to review your account. Check your connection and sign in again. If this continues, contact support.');
    } finally { busy.value = false; }
}

async function submit() {
    const value = review.value;
    if (!ready.value || !current() || !value) return;
    if (value.expiresAt <= Date.now()) return expire();
    busy.value = true;
    clearTimeout(expiry);
    try {
        const result = parseAccountReceipt(await request<unknown>('confirm', {
            confirmation: value.confirmation, phrase: exactPhrase,
            ...(value.providerId !== 'clerk' ? { reauth: password.value } : {}),
        }));
        // The dashboard may have been dismissed while the server committed.
        // Keep a confirmed receipt for this account even if its form is gone.
        if (session.data.value?.session?.user?.id !== owner) return;
        reset();
        rememberAccountReceipt(result);
        receipt.value = result;
        props.notifySignedOut();
        // Let the signed-in shell dispose its workspace/tab subscriptions
        // before logout detaches the database and clears the active scope.
        await nextTick();
        const activeUser = session.data.value?.session?.user?.id;
        if (activeUser && activeUser !== owner) return;
        invalidateOfflineWorkspace();
        offline.value = null;
        const clearing = cleanupConfirmedLogout({ session: null, appAccessAllowed: false }, app, owner);
        app.runWithContext(() => clearClientWorkspaceSession());
        await clearing.catch(() => undefined);
    } catch (cause) {
        if (!current()) return;
        reset();
        error.value = explainFailure(cause, 'The request could not be confirmed. Check your account or contact support before trying again.');
    } finally { busy.value = false; }
}
</script>
<style scoped>
.account-removal {
    container-type: inline-size;
}

.impact-list {
    display: grid;
    gap: 12px;
    border-top: 1px solid var(--ui-border);
    padding-top: 16px;
}

.impact-list li {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    align-items: center;
    gap: 12px;
    line-height: 1.45;
    color: var(--md-on-surface-variant, var(--md-on-surface));
}

.impact-list strong {
    color: var(--md-on-surface);
    font-weight: 600;
}

.impact-list .app-icon {
    width: 20px;
    height: 20px;
}

.deletion-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 16px;
    border-top: 1px solid var(--ui-border);
}

.deletion-actions > button {
    justify-content: center;
    min-height: 40px;
    padding-inline: 16px;
}

@container (max-width: 340px) {
    form .deletion-actions {
        flex-direction: column-reverse;
        align-items: stretch;
    }
    .deletion-actions > button {
        white-space: normal;
    }
}
</style>
