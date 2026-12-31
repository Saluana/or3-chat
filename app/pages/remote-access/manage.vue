<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { directory, DirectoryError } from '~/features/remote-access/directory';
import { validRemoteName, type RemoteSettings } from '~~/shared/remote-access/hosted';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });
const session = useSessionContext({ autoLoad: false });
const icon = useIcon('glyph.laptop');
const busy = ref(false);
const problem = ref(false);
const binding = ref<RemoteSettings>();
const owner = ref('');
const email = ref('');
const suffix = ref('');
const input = ref('');
const name = computed(() => input.value.trim().toLowerCase());
const address = computed(() => binding.value?.address);
const customUrl = computed(() => address.value ? 'https://' + address.value.name + suffix.value : '');
const available = ref('');
const hint = ref('');
const copied = ref(false);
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
    suffix.value = '.' + location.hostname;
    void update();
});

function failure(error: unknown) {
    const code = error instanceof DirectoryError ? error.status : 0;
    if (code === 409) return 'That address is taken. Try another name.';
    if (code === 400) return 'Choose another name.';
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
    busy.value = true;
    hint.value = '';
    copied.value = false;
    try {
        binding.value = await directory('address', { name: address.value?.name ?? name.value, enabled }, undefined, owner.value);
        input.value = '';
    } catch (error) { hint.value = failure(error); }
    finally { busy.value = false; }
}
async function copy() {
    try {
        await navigator.clipboard.writeText(customUrl.value);
        copied.value = true;
    } catch { hint.value = 'Select the address above to copy it.'; }
}
</script>

<template>
    <PlainCard :icon="icon" :busy="busy">
        <h1 class="text-lg font-semibold">Remote access</h1>
        <template v-if="problem">
            <p role="alert">Couldn’t confirm access. Check the connection and try again.</p>
            <UButton color="neutral" variant="outline" @click="update()">Try again</UButton>
        </template>
        <template v-else-if="binding">
            <p v-if="email" class="text-sm text-muted break-all">{{ email }}</p>
            <p v-if="!binding.paid" class="text-sm">Remote access and custom addresses require a paid OR3 plan.</p>
            <template v-else>
                <template v-if="address">
                    <p class="break-all select-all font-medium">{{ customUrl }}</p>
                    <p class="text-sm text-muted">{{ address.enabled
                        ? (binding.origin ? 'Opens your original address so paired devices stay connected.' : 'Reserved for you. Connect your Mac to start using it.')
                        : 'Off. This name stays reserved for you.' }}</p>
                    <div class="flex flex-wrap justify-center gap-2">
                        <UButton v-if="address.enabled && binding.origin" @click="copy">{{ copied ? 'Copied' : 'Copy link' }}</UButton>
                        <UButton color="neutral" variant="outline" :disabled="busy" @click="save(!address.enabled)">
                            {{ address.enabled ? 'Use automatic address' : 'Use custom address' }}
                        </UButton>
                    </div>
                </template>
                <form v-else class="w-full space-y-3 text-left" @submit.prevent="save(true)">
                    <label for="remote-name" class="text-sm font-medium">Custom address</label>
                    <div class="flex items-center gap-1">
                        <UInput id="remote-name" v-model="input" class="min-w-0 flex-1" maxlength="32"
                            autocomplete="off" autocapitalize="none" :spellcheck="false" :disabled="busy"
                            placeholder="my-mac" aria-describedby="address-hint" />
                        <span class="text-sm text-muted break-all">{{ suffix }}</span>
                    </div>
                    <p id="address-hint" role="status" class="text-sm text-muted break-words">
                        {{ hint || (available ? available + suffix + ' is available.' : name ? 'Checking…' : 'Optional. Your automatic address stays the same.') }}
                    </p>
                    <UButton v-if="canRetry" type="button" color="neutral" variant="ghost" @click="retry++">Try again</UButton>
                    <p class="text-sm">One name per account. You can turn it off, but you can’t rename it.</p>
                    <UButton type="submit" :disabled="busy || !available || available !== name">Claim address</UButton>
                </form>
                <p v-if="address && hint" role="alert" class="text-sm text-error">{{ hint }}</p>
            </template>
            <div v-if="binding.origin" class="w-full space-y-3 border-t border-default pt-4">
                <p class="text-sm break-all select-all">{{ binding.origin }}</p>
                <p class="text-sm text-muted">Disconnecting stops remote access within five minutes. Your files stay on the Mac.</p>
                <UButton color="error" variant="soft" :disabled="busy" @click="update(true)">Disconnect Mac</UButton>
            </div>
            <p v-else-if="!address?.enabled" role="status" class="text-sm text-muted">No Mac is connected.</p>
        </template>
        <UButton color="neutral" variant="ghost" to="/">Back to OR3</UButton>
    </PlainCard>
</template>
