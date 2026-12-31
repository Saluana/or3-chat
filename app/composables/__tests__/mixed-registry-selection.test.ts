import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeContributionSurfaceSelection } from '../plugins/contribution-surface-selection';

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

    it('keeps a selected action live across reloads and ignores stale disposal', async () => {
        const original = await import('../editor/useDocumentAiActions');
        initializeContributionSurfaceSelection(['document-ai-actions']);
        const item = { id: 'shared', label: 'original', prompt: 'example' };
        const stale = original.registerDocumentAiAction(item);
        const actions = original.useDocumentAiActions();

        vi.resetModules();
        const reloaded = await import('../editor/useDocumentAiActions');
        expect(reloaded.useDocumentAiActions().value[0]?.label).toBe('original');
        const current = reloaded.registerDocumentAiAction({ ...item, label: 'replacement' });
        expect(stale.dispose()).toBe(false);
        expect(actions.value[0]?.label).toBe('replacement');
        current.dispose();
        expect(actions.value).toEqual([]);
    });
});
