<script setup lang="ts">
import { computed, nextTick, ref, onMounted, onUnmounted } from 'vue';
import TemplateLanding from '~/components/dashboard/templates/TemplateLanding.vue';
import { resolveLockPageAdapter } from '~/core/lock-page/registry';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { PublicTemplatePage } from '~~/shared/workspace-templates/schema';
definePageMeta({ layout: false, key: (route) => route.path });
const route = useRoute(),
    slug = String(route.params.slug);
const siteName = useRuntimeConfig().public.branding?.appName ?? 'OR3';
const { data: page, error: missing } = await useFetch<PublicTemplatePage>(
    '/api/workspace-templates/public/' + encodeURIComponent(slug),
);
// Shared links preview with the title, headline and cover.
const url = useRequestURL({ xForwardedProto: true });
const cover = computed(() => page.value?.cover ? new URL(page.value.cover, url.origin).href : undefined);
useSeoMeta({
    title: () => page.value?.title ?? 'Workspace template',
    description: () => page.value?.headline,
    ogTitle: () => page.value?.title,
    ogDescription: () => page.value?.headline,
    ogType: 'website',
    ogUrl: url.origin + url.pathname,
    ogImage: () => cover.value,
    twitterCard: () => (page.value?.cover ? 'summary_large_image' : 'summary'),
});
const session = useSessionContext({ autoLoad: false });
const { changeActiveWorkspace } = useWorkspaceManagerSession(session);
const { promptSignIn } = useSignInGate();
const hydrated = ref(false);
const auth = ref(false),
    confirm = ref(false),
    busy = ref(false),
    choosing = ref(false),
    error = ref(''),
    warnings = ref<string[]>([]);
const authProvider = useRuntimeConfig().public.authProvider;
const authComponent = computed(() => resolveLockPageAdapter(authProvider)?.component);
const landing = ref<HTMLElement>();
const actionPanel = ref<HTMLElement>();
async function focusAction() {
    await nextTick();
    const panel = actionPanel.value;
    (panel?.querySelector<HTMLElement>('input[type="email"]') ?? panel)?.focus();
}
async function cancelCreate() {
    confirm.value = false;
    await nextTick();
    landing.value?.querySelector<HTMLElement>('[data-template-primary-action]')?.focus();
}
const id = ref('');
const account = ref('');
const storageKey = computed(() => 'template-use:' + session.data.value?.session?.user?.id + ':' + slug);
const appearanceRevision = useState('workspace-template-appearance-revision', () => 0);
const headers = { 'x-or3-cloud-intent': 'mutation' };
const setupRequest = new AbortController();
async function useAction(action: 'inspect' | 'create') {
    const body = { action, slug, account: account.value, requestId: id.value };
    const delays = [400, 800, 1600];
    for (let attempt = 0; ; attempt++) {
        try {
            return await $fetch('/api/workspace-templates/use', {
                method: 'POST',
                headers,
                body,
                signal: setupRequest.signal,
            });
        } catch (e) {
            const code = (e as { data?: { data?: { code?: string } } })?.data?.data?.code;
            const delay = delays[attempt];
            if (setupRequest.signal.aborted || delay === undefined ||
                (code !== 'TEMPLATE_SETUP_BUSY' && code !== 'TEMPLATE_FIRST_WORKSPACE_PENDING')) throw e;
            await new Promise(resolve => setTimeout(resolve, delay));
            if (setupRequest.signal.aborted) throw e;
        }
    }
}
function failed(e: unknown) {
    error.value =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ||
        'Select Use this workspace or Create workspace again to resume setup.';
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
        appearanceRevision.value++;
        warnings.value = result.warnings ?? [];
        sessionStorage.removeItem(storageKey.value);
        if (!warnings.value.length) window.location.assign('/chat');
    } catch (e) {
        failed(e);
    } finally {
        busy.value = false;
    }
}
// Counts one "Use this workspace" click per visit for the publisher's stats.
async function recordStart(signup: boolean) {
    const key = 'template-start:' + slug;
    const counted = !!sessionStorage.getItem(key);
    if (counted && !signup) return;
    await $fetch(`/api/workspace-templates/public/${encodeURIComponent(slug)}/start`, {
        method: 'POST', headers, body: { signup, counted },
    });
    sessionStorage.setItem(key, '1');
}
async function choose(auto = false) {
    if (choosing.value || busy.value) return;
    choosing.value = true;
    error.value = '';
    try {
        await session.refresh();
        if (!auto) await recordStart(!session.data.value?.session?.authenticated);
        if (!session.data.value?.session?.authenticated) {
            if (!auto) {
                auth.value = true;
                await focusAction();
            }
            return;
        }
        account.value = session.data.value.session.user!.id;
        id.value = sessionStorage.getItem(storageKey.value) || crypto.randomUUID();
        sessionStorage.setItem(storageKey.value, id.value);
        auth.value = false;
        const result = await useAction('inspect');
        if ('resume' in result && result.resume) {
            id.value = result.requestId;
            sessionStorage.setItem(storageKey.value, id.value);
            await create();
            return;
        }
        if (!auto) {
            confirm.value = true;
            await focusAction();
        }
    } catch (e) {
        failed(e);
    } finally {
        choosing.value = false;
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
onUnmounted(() => {
    setupRequest.abort();
    window.removeEventListener('or3:auth-session-changed', afterAuth);
});
</script>
<template>
    <!-- The app shell locks body scrolling, so this standalone page scrolls itself. -->
    <main
        ref="landing"
        class="flex h-dvh flex-col overflow-y-auto overscroll-contain scroll-smooth"
        :style="page?.pageColor ? { backgroundColor: page.pageColor } : undefined"
        :class="missing || !page ? 'bg-muted px-4 py-8' : 'bg-default'"
    >
        <div
            v-if="missing || !page"
            class="mx-auto my-auto flex w-full max-w-md flex-col items-center rounded-2xl border border-default bg-default px-6 py-10 text-center shadow-sm"
        >
            <span class="flex size-12 items-center justify-center rounded-full bg-elevated text-muted">
                <UIcon name="i-lucide-link-2-off" class="size-6" />
            </span>
            <h1 class="mt-4 text-lg font-semibold text-highlighted">This template isn’t available</h1>
            <p class="mt-1 text-sm text-muted">Check the address or ask the person who shared it for a current link.</p>
            <UButton class="mt-6" to="/chat" color="neutral" variant="outline">Open {{ siteName }}</UButton>
        </div>
        <TemplateLanding v-else v-slot="{ buttonStyle }" :page="page" :action-disabled="!hydrated || busy || choosing" @use="choose()" @sign-in="promptSignIn">
            <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :title="error" />
            <div
                v-if="warnings.length"
                role="status"
                class="rounded-xl border border-default bg-elevated/50 p-4"
            >
                <div class="flex items-start gap-3">
                    <span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
                        <UIcon name="i-lucide-check" class="size-4.5" aria-hidden="true" />
                    </span>
                    <div class="min-w-0">
                        <h2 class="font-medium text-highlighted">Your workspace is ready</h2>
                        <p class="mt-0.5 text-sm text-muted">Everything is set up and waiting for you.</p>
                    </div>
                </div>
                <UButton class="mt-4" :style="buttonStyle" block size="lg" to="/chat" trailing-icon="i-lucide-arrow-right">Open workspace</UButton>
                <p class="mt-3 flex items-start gap-2 text-xs text-muted">
                    <UIcon name="i-lucide-info" class="mt-px size-3.5 shrink-0" aria-hidden="true" />
                    <span>When you have a moment, finish setting up {{ warnings.join(', ') }} in Dashboard → Marketplace.</span>
                </p>
            </div>
            <div v-else-if="auth" ref="actionPanel" tabindex="-1">
                <ClientOnly>
                    <component :is="authComponent" v-if="authComponent" />
                    <UButton v-else block size="lg" to="/welcome">Continue to sign in</UButton>
                </ClientOnly>
            </div>
            <div v-else-if="confirm" ref="actionPanel" tabindex="-1" role="group" aria-labelledby="template-confirm-heading" class="rounded-xl border border-default bg-elevated/50 p-4">
                <h2 id="template-confirm-heading" class="font-medium text-highlighted">Create a new workspace from {{ page.title }}?</h2>
                <p class="mt-1 text-sm text-muted">
                    Your current workspaces stay as they are.
                </p>
                <div class="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <UButton color="neutral" variant="outline" :disabled="busy" @click="cancelCreate"
                        >Cancel</UButton
                    >
                    <UButton :style="buttonStyle" :loading="busy" @click="create">Create workspace</UButton>
                </div>
            </div>
            <template v-else>
                <UButton data-template-primary-action :style="buttonStyle" block size="xl" :disabled="!hydrated" :loading="busy || choosing" @click="choose()">{{
                    page.action || 'Use this workspace'
                }}</UButton>
                <p v-if="!session.data.value?.session?.authenticated" class="text-sm text-muted">
                    Already have an account?
                    <UButton color="neutral" variant="link" class="p-0 text-highlighted hover:underline" :disabled="!hydrated" @click="promptSignIn">Sign in</UButton>
                </p>
            </template>
        </TemplateLanding>
    </main>
</template>
