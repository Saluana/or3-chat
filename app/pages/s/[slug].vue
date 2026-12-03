<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from 'vue';
import TemplateLanding from '~/components/dashboard/templates/TemplateLanding.vue';
import { resolveLockPageAdapter } from '~/core/lock-page/registry';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { PublicTemplatePage } from '~~/shared/workspace-templates/schema';
definePageMeta({ layout: false, key: (route) => route.path });
const route = useRoute(),
    slug = String(route.params.slug);
const { data: page, error: missing } = await useFetch<PublicTemplatePage>(
    '/api/workspace-templates/public/' + encodeURIComponent(slug),
);
useSeoMeta({
    title: () => page.value?.title ?? 'Workspace template',
    description: () => page.value?.headline,
});
const session = useSessionContext({ autoLoad: false });
const { changeActiveWorkspace } = useWorkspaceManagerSession(session);
const { promptSignIn } = useSignInGate();
const hydrated = ref(false);
const auth = ref(false),
    confirm = ref(false),
    busy = ref(false),
    error = ref(''),
    warnings = ref<string[]>([]);
const authComponent = computed(() => resolveLockPageAdapter('basic-auth')?.component);
const id = ref('');
const account = ref('');
const storageKey = computed(() => 'template-use:' + session.data.value?.session?.user?.id + ':' + slug);
const appearanceRevision = useState('workspace-template-appearance-revision', () => 0);
const headers = { 'x-or3-cloud-intent': 'mutation' };
function useAction(action: 'inspect' | 'create' | 'apply') {
    return $fetch('/api/workspace-templates/use', {
        method: 'POST',
        headers,
        body: { action, slug, account: account.value, requestId: id.value },
    });
}
function failed(e: unknown) {
    error.value =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ||
        'Workspace setup could not finish. Try again.';
}
async function create() {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    try {
        const result = await useAction('create');
        if (!('target' in result) || !result.target) throw new Error();
        id.value = result.requestId!;
        sessionStorage.setItem(storageKey.value, id.value);
        if (session.data.value?.session?.workspace?.id !== result.target) {
            const change = await changeActiveWorkspace(result.target, async (id) => {
                await $fetch('/api/workspaces/active', { method: 'POST', headers, body: { id } });
            });
            if (!change.committed) throw new Error('Workspace selection changed.');
        }
        const applied = await useAction('apply');
        appearanceRevision.value++;
        warnings.value = ('warnings' in applied && applied.warnings) || [];
        sessionStorage.removeItem(storageKey.value);
        if (!warnings.value.length) window.location.assign('/chat');
    } catch (e) {
        failed(e);
    } finally {
        busy.value = false;
    }
}
async function choose(auto = false) {
    error.value = '';
    try {
        await session.refresh();
        if (!session.data.value?.session?.authenticated) {
            if (!auto) auth.value = true;
            return;
        }
        account.value = session.data.value.session.user!.id;
        id.value = sessionStorage.getItem(storageKey.value) || crypto.randomUUID();
        sessionStorage.setItem(storageKey.value, id.value);
        auth.value = false;
        const result = await useAction('inspect');
        if ('newSignup' in result && result.newSignup) {
            await create();
            return;
        }
        if (!auto) confirm.value = true;
    } catch (e) {
        failed(e);
    }
}
function afterAuth() {
    void choose();
}
onMounted(async () => {
    window.addEventListener('or3:auth-session-changed', afterAuth);
    if (page.value) await choose(true);
    hydrated.value = true;
});
onUnmounted(() => window.removeEventListener('or3:auth-session-changed', afterAuth));
</script>
<template>
    <main class="min-h-dvh bg-muted px-2 py-4 sm:py-8">
        <p v-if="missing || !page" class="section-card mx-auto max-w-md">
            This workspace template is unavailable. <NuxtLink to="/chat">Open OR3</NuxtLink>
        </p>
        <TemplateLanding
            v-else
            :page="page"
            class="rounded-xl border border-default"
            @use="choose()"
            @sign-in="promptSignIn"
        >
            <template #default>
                <UAlert v-if="error" color="error" :title="error" />
                <template v-if="warnings.length"
                    ><p>Review these plugins in the workspace: {{ warnings.join(', ') }}</p>
                    <UButton block to="/chat">Open workspace</UButton></template
                >
                <template v-else-if="auth"
                    ><ClientOnly
                        ><component :is="authComponent" v-if="authComponent" /><UButton v-else to="/welcome"
                            >Continue to sign in</UButton
                        ></ClientOnly
                    ></template
                >
                <template v-else-if="confirm"
                    ><h2 class="font-semibold">Create a new {{ page.title }} workspace?</h2>
                    <div class="flex gap-2">
                        <UButton variant="outline" :disabled="busy" @click="confirm = false">Cancel</UButton
                        ><UButton :loading="busy" @click="create">Create workspace</UButton>
                    </div></template
                >
                <template v-else
                    ><UButton block :disabled="!hydrated" :loading="busy" @click="choose()"
                        >Use this workspace</UButton
                    ><UButton
                        v-if="!session.data.value?.session?.authenticated"
                        block
                        variant="outline"
                        :disabled="!hydrated"
                        @click="promptSignIn"
                        >Sign in</UButton
                    ></template
                >
            </template>
        </TemplateLanding>
    </main>
</template>
