<script setup lang="ts">
/** Phone landing page. No offer or credentials travel in the QR code. */
import { onMounted, ref } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useLinkedConnection } from '~/composables/agents/linkedTransport';
import { openAgentLink } from '~/composables/agents/openAgentLink';
import { refreshAgentPolicy, useAgentAccess } from '~/composables/agents/useAgentAccess';
import { nameThisDevice } from '../../../packages/agent-link/src/secure/passkey';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });

const access = useAgentAccess();
const router = useRouter();
const toast = useToast();
const icon = useIcon('ui.shield');
const loading = useIcon('ui.loading');
const state = ref<'checking' | 'ready' | 'linked' | 'unavailable' | 'failed' | 'opening'>('checking');
const name = ref('');
const site = ref('');
const host = ref('');

async function check() {
    state.value = 'checking';
    name.value = nameThisDevice();
    site.value = window.location.host;
    const connection = useLinkedConnection();
    if (!connection || connection.thisMac || access.isStaticBuild) {
        state.value = 'unavailable';
        return;
    }
    await refreshAgentPolicy();
    if (!access.instanceEnabled.value || access.noRelay.value) {
        state.value = access.instanceOff.value || access.noRelay.value ? 'unavailable' : 'failed';
        return;
    }
    const saved = await connection.saved();
    host.value = saved?.hostName ?? '';
    state.value = saved ? 'linked' : 'ready';
}

async function open() {
    if (state.value !== 'ready') return;
    state.value = 'opening';
    try {
        await openAgentLink(router, access.setUserEnabled);
    } catch {
        state.value = 'failed';
        toast.add({ title: 'Couldn’t open Agents. Try again.', color: 'warning' });
    }
}
onMounted(check);
</script>

<template>
    <PlainCard :icon="state === 'checking' || state === 'opening' ? loading : icon"
        :busy="state === 'checking' || state === 'opening'">
        <h1 class="text-lg font-semibold break-words" role="status">
            {{ state === 'checking' ? 'Checking this browser…' : state === 'opening' ? 'Opening Agents…'
                : state === 'linked' ? 'Already linked to ' + host
                : state === 'unavailable' ? 'Linking is unavailable here'
                : state === 'failed' ? 'Couldn’t reach Agents' : 'Link ' + name + '?' }}
        </h1>
        <template v-if="state === 'ready'">
            <p class="text-sm text-balance">Continue only if you started linking on your Mac and trust <strong class="break-all">{{ site }}</strong>.</p>
            <p class="text-sm text-balance text-(--md-on-surface-variant)">This turns on Agents. Compare the six digits on both screens before allowing access on your Mac.</p>
            <UButton block size="touch" data-link @click="open">Link your device</UButton>
        </template>
        <p v-if="state === 'unavailable'" class="text-sm text-balance">Use a browser on your other device and sign in to the same OR3 site with Agents and device linking enabled.</p>
        <UButton v-if="state === 'failed'" block size="touch" @click="check">Try again</UButton>
        <UButton v-if="state !== 'checking' && state !== 'opening'" block size="touch" color="neutral" variant="ghost"
            to="/chat">{{ state === 'ready' ? 'Cancel' : 'Open OR3' }}</UButton>
    </PlainCard>
</template>
