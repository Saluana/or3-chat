<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { directory, DirectoryError } from '~/features/remote-access/directory';
import { validRemoteName, workspaceSite, type RemoteSettings } from '~~/shared/remote-access/hosted';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });
const session = useSessionContext({ autoLoad: false });
const laptop = useIcon('glyph.laptop');
const copyIcon = useIcon('ui.copy');
const checkIcon = useIcon('ui.check');
const busy = ref(false);
const saving = ref(false);
const problem = ref(false);
const binding = ref<RemoteSettings>();
const owner = ref('');
const email = ref('');
const suffix = computed(() => {
    const site = import.meta.client ? workspaceSite(location.origin) : '';
    return site ? '.' + new URL(site).hostname : '';
});
const input = ref('');
const name = computed(() => input.value.trim().toLowerCase());
const address = computed(() => binding.value?.address);
const customUrl = computed(() => address.value ? 'https://' + address.value.name + suffix.value : '');
const available = ref('');
const hint = ref('');
const copied = ref('');
const copyError = ref('');
let copyTimer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(copyTimer));
const retry = ref(0);
const canRetry = ref(false);

async function update(revoke = false) {
    if (busy.value) return;
    busy.value = true;
    problem.value = false;
    try {
        if (!session.data.value?.session?.user) await session.refresh({ dedupe: 'defer' });
        if (revoke && binding.value?.origin) await directory('revoke', {
            origin: binding.value.origin, revision: binding.value.revision,
        }, undefined, owner.value);
        owner.value = session.data.value?.session?.user?.id ?? '';
        email.value = session.data.value?.session?.user?.email ?? '';
        if (!owner.value) throw new DirectoryError(401);
        binding.value = await directory('binding', undefined, undefined, owner.value);
    } catch { problem.value = true; }
    finally { busy.value = false; }
}
onMounted(() => {
    void update();
});

function failure(error: unknown) {
    const code = error instanceof DirectoryError ? error.status : 0;
    if (code === 409) return 'That address is taken. Try another name.';
    if (code === 400) return 'Choose another name.';
    if (code === 423) return 'Remote access is suspended. Contact OR3 support.';
    if (code === 402) return 'A paid OR3 plan is required.';
    if (code === 403 || code === 401) return 'Check your signed-in account and reload this page.';
    return 'Couldn’t confirm the address. Try again.';
}
watch([name, retry], ([value], _, cleanup) => {
    available.value = hint.value = '';
    canRetry.value = false;
    if (!value || address.value) return;
    if (!validRemoteName(value)) {
        hint.value = 'Use 3–32 letters or numbers with single hyphens between them. Some names are reserved.';
        return;
    }
    const abort = new AbortController();
    const timer = setTimeout(async () => {
        try {
            await directory('address/check', { name: value }, abort.signal, owner.value);
            if (!abort.signal.aborted) available.value = value;
        } catch (error) {
            if (!abort.signal.aborted) {
                hint.value = failure(error);
                canRetry.value = !(error instanceof DirectoryError) || error.status === 429 || error.status >= 500;
            }
        }
    }, 350);
    cleanup(() => { clearTimeout(timer); abort.abort(); });
});

async function save(enabled: boolean) {
    if (busy.value || (!address.value && (!name.value || available.value !== name.value))) return;
    busy.value = saving.value = true;
    hint.value = '';
    copied.value = copyError.value = '';
    try {
        binding.value = await directory('address', { name: address.value?.name ?? name.value, enabled }, undefined, owner.value);
        input.value = '';
    } catch (error) { hint.value = failure(error); }
    finally { busy.value = saving.value = false; }
}
async function copy(url: string) {
    copied.value = copyError.value = '';
    try {
        await navigator.clipboard.writeText(url);
        copied.value = url;
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copied.value = ''; }, 2000);
    } catch { copyError.value = url; }
}
</script>

<template>
    <PlainCard :pose="problem ? undefined : 'settings'" :busy="busy">
        <h1>Remote access</h1>
        <template v-if="problem">
            <p role="alert">Couldn’t confirm access. Check the connection and try again.</p>
            <UButton block class="access-action" @click="update()">Try again</UButton>
        </template>
        <template v-else-if="binding">
            <p v-if="email" class="access-account">{{ email }}</p>
            <p v-if="binding.suspended">Remote access is suspended for this account. Contact OR3 support.</p>
            <p v-else-if="!binding.paid">Remote access and custom addresses require a paid OR3 plan.</p>
            <div v-else-if="address" class="address-group">
                <h2>Custom address</h2>
                <span class="select-all font-medium">{{ customUrl }}</span>
                <p>{{ address.enabled
                    ? (binding.origin ? 'Pair this browser once at the new address. Your original address still works.' : 'Reserved for you. Connect your Mac to start using it.')
                    : 'Off. This name stays reserved for you.' }}</p>
                <UButton v-if="address.enabled && binding.origin" block class="access-action" @click="copy(customUrl)">
                    {{ copied === customUrl ? 'Copied' : 'Copy link' }}
                </UButton>
                <p v-if="copyError === customUrl" role="alert">Select the address above to copy it.</p>
                <UButton block color="neutral" variant="outline" size="touch" :loading="saving" :disabled="busy" @click="save(!address.enabled)">
                    {{ address.enabled ? 'Use automatic address' : 'Use custom address' }}
                </UButton>
                <p v-if="hint" role="alert">{{ hint }}</p>
            </div>
            <form v-else class="address-group" @submit.prevent="save(true)">
                <label for="remote-name">Custom address</label>
                <div class="address-field">
                    <UInput id="remote-name" v-model="input" class="min-w-0 flex-1" maxlength="32" variant="none"
                        :ui="{ base: 'border-0! shadow-none! ring-0! bg-transparent!' }"
                        autocomplete="off" autocapitalize="none" :spellcheck="false" :disabled="busy" size="xl"
                        placeholder="my-mac" aria-describedby="address-hint address-terms" :aria-invalid="!!hint" />
                    <span>{{ suffix }}</span>
                </div>
                <div>
                    <p id="address-hint" role="status" :class="{ 'text-error': hint }">
                        {{ hint || (available ? available + suffix + ' is available.' : name ? 'Checking…' : 'Your original address will still work.') }}
                    </p>
                    <UButton v-if="canRetry" type="button" color="neutral" variant="ghost" @click="retry++">Try again</UButton>
                    <p id="address-terms">One name per account. You can turn it off, but you can’t rename it.</p>
                </div>
                <UButton block class="access-action" size="touch" type="submit" :loading="saving" :disabled="busy || !available || available !== name">
                    Claim address
                </UButton>
            </form>
            <div v-if="binding.origin" class="address-group original">
                <div class="flex items-center gap-3">
                    <UIcon :name="laptop" class="size-5 shrink-0" aria-hidden="true" />
                    <span class="min-w-0 flex-1 select-all font-medium">{{ binding.origin.replace(/^https:\/\//, '') }}</span>
                    <UButton color="neutral" variant="ghost" class="size-11 justify-center"
                        :icon="copied === binding.origin ? checkIcon : copyIcon" aria-label="Copy original address"
                        @click="copy(binding.origin)" />
                </div>
                <span class="sr-only" role="status">{{ copied === binding.origin ? 'Copied' : '' }}</span>
                <p v-if="copyError === binding.origin" role="alert">Select the address above to copy it.</p>
                <p>Disconnecting stops remote access within five minutes. Your files stay on the Mac.</p>
                <UButton color="error" variant="link" class="self-start min-h-11 px-0!" :loading="busy && !saving" :disabled="busy" @click="update(true)">Disconnect Mac</UButton>
            </div>
            <p v-else-if="!address?.enabled" role="status">No Mac is connected.</p>
        </template>
        <p v-else role="status">Checking your account…</p>
        <UButton block class="access-secondary" color="neutral" variant="ghost" to="/">Back to OR3</UButton>
    </PlainCard>
</template>

<style scoped>
.address-group { display: flex; flex-direction: column; gap: .875rem; margin-top: .5rem; }
.address-group :is(label, h2) { font-size: 1.0625rem; font-weight: 600; }
.address-group p { font-size: .9375rem; }
.address-field {
    display: flex;
    align-items: center;
    min-height: 3rem;
    border: var(--md-border-width) solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
}
.address-field:focus-within { outline: 2px solid var(--md-primary); outline-offset: 2px; }
.address-field span { max-width: 55%; padding-right: .875rem; color: var(--md-on-surface-variant); }
.original { padding-top: 1rem; border-top: var(--md-border-width) solid var(--md-border-color); gap: .5rem; }
</style>
