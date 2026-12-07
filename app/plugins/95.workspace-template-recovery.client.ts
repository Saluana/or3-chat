import { useSessionContext } from '~/composables/auth/useSessionContext';
import { TEMPLATE_READY_KEY } from '~/utils/template-ready';

export default defineNuxtPlugin(app => {
    if (!useRuntimeConfig().public.ssrAuthEnabled) return;
    const session = useSessionContext({ autoLoad: false });
    const route = useRoute();
    const { changeActiveWorkspace } = useWorkspaceManagerSession(session);
    const appearanceRevision = useState('workspace-template-appearance-revision', () => 0);
    const headers = { 'x-or3-cloud-intent': 'mutation' };
    app.hook('app:mounted', () => {
        watch(() => session.data.value?.session?.user?.id, async (account, _, invalidate) => {
            if (!account || !session.data.value?.workspaceTemplatesEnabled || route.path.startsWith('/s/')) return;
            let current = true;
            invalidate(() => { current = false; });
            const active = () => current && session.data.value?.session?.user?.id === account && !route.path.startsWith('/s/');
            try {
                const pending = await $fetch<unknown, '/api/workspace-templates/pending'>('/api/workspace-templates/pending');
                if (!pending || pending.account !== account || !active()) return;
                const body = { account, slug: pending.slug, requestId: pending.id };
                const result = await $fetch<{ target?: string }, '/api/workspace-templates/use'>('/api/workspace-templates/use', { method: 'POST', headers, body: { ...body, action: 'create' } });
                if (!('target' in result) || !result.target || !active()) return;
                if (session.data.value?.session?.workspace?.id !== result.target) {
                    const switched = await changeActiveWorkspace(result.target, async id => {
                        if (!active()) throw new Error('Workspace setup account changed.');
                        await $fetch<void, '/api/workspaces/active'>('/api/workspaces/active', { method: 'POST', headers, body: { id } });
                    });
                    if (!active() || !switched.committed) return;
                }
                if (!active()) return;
                sessionStorage.setItem(TEMPLATE_READY_KEY, result.target);
                appearanceRevision.value++;
            } catch (error) {
                if (active()) console.warn('[templates] Workspace setup will resume on the next app visit.', error);
            }
        }, { immediate: true });
    });
});
