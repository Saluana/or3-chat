<script setup lang="ts">
import { computed, nextTick, ref, onMounted, onUnmounted } from 'vue';
import TemplateLanding from '~/components/dashboard/templates/TemplateLanding.vue';
import { resolveLockPageAdapter } from '~/core/lock-page/registry';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { TemplatePluginList } from '~~/shared/shop/view';
import { TEMPLATE_ENTERED_KEY, TEMPLATE_READY_KEY } from '~/utils/template-ready';
import type { PublicTemplatePage } from '~~/shared/workspace-templates/schema';
definePageMeta({ layout: false, key: (route) => route.path });
const route = useRoute(),
    slug = String(route.params.slug);
const siteName = useRuntimeConfig().public.branding?.appName ?? 'OR3';
const publicUrl = `/api/workspace-templates/public/${encodeURIComponent(slug)}` as const;
const { data: page, error: missing } = await useFetch<PublicTemplatePage>(publicUrl);
const { data: needs, error: needsError, status: needsStatus, refresh: refreshNeeds } = useFetch<TemplatePluginList>(
    `${publicUrl}/plugins`, { server: false, lazy: true, immediate: !!page.value },
);
const needsPending = computed(() => needsStatus.value === 'idle' || needsStatus.value === 'pending');
const visibleNeeds = computed(() => needsStatus.value === 'success' ? needs.value : undefined);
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
    error = ref('');
const authProvider = useRuntimeConfig().public.authProvider;
const authComponent = computed(() => resolveLockPageAdapter(authProvider)?.component);
const landing = ref<HTMLElement>();
const actionPanel = ref<HTMLElement>();
async function focusAction() {
    await nextTick();
    const panel = actionPanel.value;
    (panel?.querySelector<HTMLElement>('input[name="email"], input[type="email"]') ?? panel)?.focus();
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
type TemplateUseResult = { requestId: string } & ({ resume: boolean } | { target: string; pluginsPending: boolean });
async function useAction(action: 'inspect' | 'create', displayedTerms?: string) {
    const body = { action, slug, account: account.value, requestId: id.value, terms: displayedTerms, deferPlugins: action === 'create' };
    const delays = [400, 800, 1600];
    for (let attempt = 0; ; attempt++) {
        try {
            return await $fetch<TemplateUseResult, '/api/workspace-templates/use'>('/api/workspace-templates/use', {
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
async function create(displayedTerms: string | undefined) {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    try {
        const result = await useAction('create', displayedTerms);
        if (!('target' in result) || !result.target) throw new Error();
        id.value = result.requestId;
        sessionStorage.setItem(storageKey.value, id.value);
        if (session.data.value?.session?.workspace?.id !== result.target) {
            const change = await changeActiveWorkspace(result.target, async (id) => {
                await $fetch<void, '/api/workspaces/active'>('/api/workspaces/active', { method: 'POST', headers, body: { id } });
            });
            if (!change.committed) throw new Error('Workspace selection changed.');
        }
        appearanceRevision.value++;
        sessionStorage.removeItem(storageKey.value);
        if (result.pluginsPending) sessionStorage.setItem(TEMPLATE_ENTERED_KEY, result.target);
        else sessionStorage.setItem(TEMPLATE_READY_KEY, result.target);
        window.location.assign('/chat');
    } catch (e) {
        failed(e);
    } finally {
        busy.value = false;
    }
}
// Counts one "Use this workspace" click per visit for the publisher's stats.
async function recordStart(signup: boolean, displayedTerms: string | undefined) {
    const key = 'template-start:' + slug;
    const counted = !!sessionStorage.getItem(key);
    if (counted && !signup) return;
    await $fetch<void, `${typeof publicUrl}/start`>(`${publicUrl}/start`, {
        method: 'POST', headers, body: { signup, counted, terms: displayedTerms },
    });
    sessionStorage.setItem(key, '1');
}
async function choose(source: 'click' | 'mount' | 'auth' = 'click') {
    if (choosing.value || busy.value) return;
    const displayedTerms = source === 'click' ? visibleNeeds.value?.terms : undefined;
    choosing.value = true;
    error.value = '';
    try {
        await session.refresh();
        if (source === 'click') await recordStart(!session.data.value?.session?.authenticated, displayedTerms);
        if (!session.data.value?.session?.authenticated) {
            if (source === 'click') {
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
            await create(displayedTerms);
            return;
        }
        if (source !== 'mount') {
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
    void choose('auth');
}
onMounted(async () => {
    window.addEventListener('or3:auth-session-changed', afterAuth);
    if (page.value) await choose('mount');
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
        <TemplateLanding v-else v-slot="{ buttonStyle }" :page="page" :plugins="visibleNeeds?.items" :plugins-pending="needsPending" :action-disabled="!hydrated || busy || choosing" @use="choose()" @sign-in="promptSignIn">
            <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :title="error" />
            <p v-if="needsError" class="text-sm text-muted" role="status">
                The plugin details didn’t load. You can still create the workspace.
                <UButton color="neutral" variant="link" class="p-0 text-highlighted hover:underline" @click="refreshNeeds()">Try again</UButton>
            </p>
            <div v-if="auth" ref="actionPanel" tabindex="-1">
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
                    <UButton :style="buttonStyle" :loading="busy" @click="create(visibleNeeds?.terms)">Create workspace</UButton>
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
