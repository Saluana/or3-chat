import { shopError, useShopRecommendations } from '~/components/shop/shop-ui';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';
import { TEMPLATE_ENTERED_KEY, TEMPLATE_READY_KEY } from '~/utils/template-ready';

const headers = { 'x-or3-cloud-intent': 'mutation' };

async function resumeSetup(body: { account: string; slug: string; requestId: string }, active: () => boolean) {
    const deadline = Date.now() + 300_000;
    let delay = 400;
    while (active()) {
        try {
            return await $fetch<{ target?: string }, '/api/workspace-templates/use'>('/api/workspace-templates/use', {
                method: 'POST', headers, body: { ...body, action: 'create' },
            });
        } catch (error) {
            if (!active() || shopError(error).code !== 'TEMPLATE_SETUP_BUSY' || Date.now() >= deadline) throw error;
            await new Promise(resolve => setTimeout(resolve, delay));
            delay = Math.min(delay * 2, 5000);
        }
    }
}

export default defineNuxtPlugin(app => {
    if (!useRuntimeConfig().public.ssrAuthEnabled) return;
    const session = useSessionContext({ autoLoad: false });
    const route = useRoute();
    const { changeActiveWorkspace } = useWorkspaceManagerSession(session);
    const { userId, workspaceId, setupTarget, setupFailed, setupRetryRevision, load } = useShopRecommendations();
    const appearanceRevision = useState('workspace-template-appearance-revision', () => 0);
    const templateReadyRevision = useState('workspace-template-ready-revision', () => 0);
    const enabled = computed(() => session.data.value?.workspaceTemplatesEnabled && !route.path.startsWith('/s/'));
    app.hook('app:mounted', () => {
        const stop = watch([userId, enabled, setupRetryRevision], async ([account, canResume], _, invalidate) => {
            if (!account || !canResume) return;
            let current = true;
            invalidate(() => {
                current = false;
                setupTarget.value = null;
            });
            const active = () => current && userId.value === account && enabled.value === true;
            let pendingTarget: string | null = null;
            try {
                const pending = await $fetch<unknown, '/api/workspace-templates/pending'>('/api/workspace-templates/pending');
                if (!pending || pending.account !== account || !active()) return;
                pendingTarget = pending.target ?? null;
                if (pendingTarget) {
                    setupFailed.value = null;
                    setupTarget.value = { account, workspace: pendingTarget };
                }
                const result = await resumeSetup({ account, slug: pending.slug, requestId: pending.id }, active);
                if (!result?.target || !active()) return;
                const { target } = result;
                const alreadyEntered = pending.contentApplied && sessionStorage.getItem(TEMPLATE_ENTERED_KEY) === target;
                if (!alreadyEntered && workspaceId.value !== target) {
                    await changeActiveWorkspace(target, async id => {
                        if (!active()) throw new Error('Workspace setup account changed.');
                        await $fetch<void, '/api/workspaces/active'>('/api/workspaces/active', { method: 'POST', headers, body: { id } });
                    });
                }
                if (!active()) return;
                if (sessionStorage.getItem(TEMPLATE_ENTERED_KEY) === target) sessionStorage.removeItem(TEMPLATE_ENTERED_KEY);
                setupFailed.value = null;
                if (!pending.contentApplied) appearanceRevision.value++;
                sessionStorage.setItem(TEMPLATE_READY_KEY, target);
                templateReadyRevision.value++;
                if (workspaceId.value === target) {
                    requestWorkspacePluginReconcile();
                    await load(true);
                }
            } catch (error) {
                if (active()) {
                    if (pendingTarget) setupFailed.value = { account, workspace: pendingTarget };
                    console.warn('[templates] Workspace setup will resume on the next app visit.', error);
                }
            } finally {
                if (current) setupTarget.value = null;
            }
        }, { immediate: true });
        app.vueApp.onUnmount(stop);
    });
});
