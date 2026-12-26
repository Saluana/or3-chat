import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { ThemePlugin } from '~/theme/_shared/types';
import { deferPostPaintBootTask } from '~/utils/boot-session';
import { revokeBackgroundBlobs } from '~/core/theme/backgrounds';
import { ref } from 'vue';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';

export default defineNuxtPlugin((app) => {
    const config = useRuntimeConfig().public;
    if (!config.ssrAuthEnabled)
        return;
    const theme = app.$theme as ThemePlugin;
    const prefs = useUserThemeOverrides(),
        session = useSessionContext().data;
    const defaults = useState('workspace-template-appearance-revision', () => 0);
    // A template's appearance only ever arrives with this request. A hydrating
    // signed-in page asks right after its first paint; any other boot once the
    // app has mounted. Either way the startup downloads stay uncontested.
    const start = () => {
        const workspaceId = computed(() => session.value?.session?.workspace?.id);
        const authorization = computed(() => {
            const payload = session.value;
            const owner = payload?.session;
            return JSON.stringify([owner?.authenticated, owner?.user?.id, owner?.role,
                owner?.authorizationRevision, payload?.appAccessAllowed, payload?.workspaceTemplatesEnabled]);
        });
        const activate = theme.setTemplateWorkspace;
        const dbGeneration = ref(getWorkspaceGeneration());
        const unsubscribeDb = subscribeActiveWorkspaceDb(({ generation }) => { dbGeneration.value = generation; });
        const stop = watch(
            [workspaceId, authorization, defaults, dbGeneration],
            async ([workspace, access], [previousWorkspace, previousAccess], invalidate) => {
                const intent = theme.getUserIntentRevision?.();
                const generation = getWorkspaceGeneration();
                let current = true;
                invalidate(() => { current = false; });
                const valid = () => current && generation === getWorkspaceGeneration() &&
                    workspace === workspaceId.value && access === authorization.value;
                const clear = () => prefs.setWorkspacePalette(undefined);
                const enabled = workspace && session.value?.appAccessAllowed && session.value.session?.authenticated
                    && session.value.workspaceTemplatesEnabled;
                const changed = workspace !== previousWorkspace || access !== previousAccess;
                // Drop private overrides and blob ownership synchronously.
                // The registered base stays mounted while the new CSS loads.
                if (changed && previousAccess !== undefined) {
                    theme.clearTemplateOwner?.();
                    revokeBackgroundBlobs();
                    clear();
                }
                if (!enabled || !workspace || !activate) {
                    clear();
                    await activate?.(null, null, valid, clear, intent);
                    return;
                }
                theme.beginTemplateResolution?.(workspace);
                let dataWorkspaceKnown = false;
                try {
                    const [data, { appearanceSchema }] = await Promise.all([
                        $fetch<unknown, '/api/workspace-templates/defaults'>('/api/workspace-templates/defaults'),
                        import('~~/shared/workspace-templates/schema'),
                    ]);
                    if (!valid()) return;
                    dataWorkspaceKnown = data.workspace === workspace && data.appearance === null;
                    const parsed = appearanceSchema.safeParse(data.appearance);
                    if (data.workspace === workspace && parsed.success) {
                        await activate(workspace, parsed.data.base, valid,
                            () => prefs.setWorkspacePalette(workspace, parsed.data), intent);
                        return;
                    }
                } catch (error) {
                    if (!valid()) return;
                    console.warn('[templates] Could not load workspace appearance', error);
                    // A transport failure is not proof that the workspace has no
                    // template. Keep an unclassified manual choice pending.
                    return;
                }
                if (valid() && dataWorkspaceKnown) await activate(null, null, valid, clear, intent);
            },
            { immediate: true, flush: 'sync' },
        );
        app.vueApp?.onUnmount(() => { stop(); unsubscribeDb(); });
    };
    if (deferPostPaintBootTask(app, 'workspace template appearance', start)) return;
    app.hook('app:mounted', start);
});
