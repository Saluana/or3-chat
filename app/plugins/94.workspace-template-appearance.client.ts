import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { ThemePlugin } from '~/theme/_shared/types';
import { deferPostPaintBootTask } from '~/utils/boot-session';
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
        watch(
            [() => session.value?.session?.workspace?.id, defaults],
            async ([workspace], [previousWorkspace], invalidate) => {
                let current = true;
                invalidate(() => {
                    current = false;
                });
                // Keep the current palette visible during a same-workspace refresh.
                if (workspace !== previousWorkspace) {
                    prefs.setWorkspacePalette(undefined);
                    await theme.setTemplateWorkspace?.(null, null, () => current);
                }
                if (!current || !workspace || !session.value?.workspaceTemplatesEnabled) return;
                try {
                    const data = await $fetch<unknown, '/api/workspace-templates/defaults'>('/api/workspace-templates/defaults');
                    if (!current || data.workspace !== workspace || !data.appearance) return;
                    prefs.setWorkspacePalette(workspace, data.appearance);
                    await theme.setTemplateWorkspace?.(workspace, data.appearance.base, () => current);
                } catch (e) {
                    if (current) console.warn('[templates] Could not load workspace appearance', e);
                }
            },
            { immediate: true },
        );
    };
    if (deferPostPaintBootTask(app, 'workspace template appearance', start)) return;
    app.hook('app:mounted', start);
});
