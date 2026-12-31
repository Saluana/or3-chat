import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeContributionSurfaceSelection } from '../plugins/contribution-surface-selection';

async function loadSurfaces() {
    const header = await import('../sidebar/useHeaderActions');
    const inspector = await import('../editor/useEditorInspectorPanels');
    const document = await import('../documents/useDocumentHistoryActions');
    const project = await import('../projects/useProjectTreeActions');
    const documentAi = await import('../editor/useDocumentAiActions');
    const { createHistoryActionRegistry } = await import('../history/createHistoryActionRegistry');
    const history = createHistoryActionRegistry('__or3TestHistoryActions');
    return [
        {
            id: 'header-actions',
            register: header.registerHeaderAction,
            read: () => header.useHeaderActions().value.map(entry => entry.action),
        },
        {
            id: 'editor-inspector-panels',
            register: inspector.registerEditorInspectorPanel,
            read: () => inspector.useEditorInspectorPanels().value,
        },
        {
            id: 'document-history-actions',
            register: document.registerDocumentHistoryAction,
            read: () => document.useDocumentHistoryActions().value,
        },
        {
            id: 'project-tree-actions',
            register: project.registerProjectTreeAction,
            read: () => project.useProjectTreeActions().value,
        },
        {
            id: 'document-ai-actions',
            register: documentAi.registerDocumentAiAction,
            read: () => documentAi.useDocumentAiActions().value,
        },
        { id: 'legacy-history', register: history.register, read: () => history.useItems().value },
    ];
}

describe('mixed contribution selections', () => {
    beforeEach(() => {
        vi.stubGlobal('__or3ContributionSurfaceSelection', undefined);
        vi.stubGlobal('__or3PluginActivationTable', undefined);
        vi.stubGlobal('__or3ContributionSurfaceKernels', undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it.each(['client-tools', 'chat-tool-cards'])('gates plugin cards independently with %s selected', async (surface) => {
        vi.useFakeTimers();
        vi.stubGlobal('__or3ToolRegistry', undefined);
        initializeContributionSurfaceSelection([surface]);
        const { useToolRegistry } = await import('~/utils/chat/tool-registry');
        const { registerToolCardBinding, resolveToolCard } = await import('../chat/tool-cards');
        const name = 'selection_test_tool';
        const tool = useToolRegistry().registerTool({
            type: 'function',
            function: { name, description: 'Test', parameters: { type: 'object', properties: {} } },
        }, () => 'ok', { ownerPluginId: 'test' });
        const card = registerToolCardBinding({
            tool: name,
            ownerPluginId: 'test',
            source: { kind: 'page', module: { mount() {} } },
        });
        expect(Boolean(resolveToolCard(name))).toBe(surface === 'chat-tool-cards');
        expect(tool.dispose()).toBe(true);
        expect(resolveToolCard(name)).toBeNull();
        expect(card.dispose()).toBe(true);
    });

    it.each([
        { selected: ['header-actions', 'project-tree-actions', 'document-ai-actions'] },
        { selected: ['document-history-actions', 'editor-inspector-panels'] },
    ])('preserves $selected across a module reload', async ({ selected }) => {
        const original = await loadSurfaces();
        initializeContributionSurfaceSelection(selected);
        const item = {
            id: 'shared', label: 'original', component: {}, icon: 'i', prompt: 'example', handler: () => {},
        };
        const stale = original.map(surface => surface.register(item));

        vi.resetModules();
        const reloaded = await loadSurfaces();
        for (const [index, surface] of reloaded.entries()) {
            expect(surface.read().map(action => action.label)).toEqual(['original']);
            const current = surface.register({ ...item, label: 'replacement' });
            expect(stale[index]!.dispose()).toBe(false);
            expect(surface.read().map(action => action.label)).toEqual(['replacement']);
            // V1 keeps factory-local projections. Only the selected V2 kernels share updates across reloads.
            expect(original[index]!.read()[0]?.label).toBe(
                selected.includes(surface.id) ? 'replacement' : 'original'
            );
            expect(current.dispose()).toBe(true);
            expect(surface.read()).toEqual([]);
            const restricted = surface.register({ ...item, access: { authRequired: true } });
            // The deprecated generic history factory predates access-aware projections.
            expect(surface.read()).toHaveLength(surface.id === 'legacy-history' ? 1 : 0);
            expect(restricted.dispose()).toBe(true);
        }
    });
});
