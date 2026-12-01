import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createSSRApp, effectScope, h, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { getGlobalMultiPaneApi, setGlobalMultiPaneApi } from '~/utils/multiPaneApi';

// Store original require/import
let originalDb: any;
let hookActionCalls: Array<{ name: string; payload: unknown }> = [];

beforeEach(async () => {
    hookActionCalls = [];
    // Mock db module
    vi.doMock('~/db/client', () => ({
        getDb: () => ({
            messages: {
                where: () => ({
                    between: () => ({
                        filter: () => ({
                            toArray: async () => [],
                        }),
                    }),
                }),
            },
        }),
    }));

    // Mock hooks
    vi.doMock('~/core/hooks/useHooks', () => {
        const actions = new Map<string, Array<(payload: unknown) => unknown>>();

        return {
            useHooks: () => ({
                addAction: vi.fn(
                    (name: string, fn: (payload: unknown) => unknown) => {
                        const existing = actions.get(name) || [];
                        existing.push(fn);
                        actions.set(name, existing);
                    }
                ),
                doAction: vi.fn(async (name: string, payload: unknown) => {
                    hookActionCalls.push({ name, payload });
                    const listeners = actions.get(name) || [];
                    for (const listener of listeners) {
                        await listener(payload);
                    }
                }),
                applyFilters: vi.fn((name: string, value: any) =>
                    Promise.resolve(value)
                ),
            }),
        };
    });
});

afterEach(() => {
    vi.doUnmock('~/db/client');
    vi.doUnmock('~/core/hooks/useHooks');
});

describe('useMultiPane - newPaneForApp', () => {
    beforeEach(() => {
        // Clean up registries
        const g = globalThis as any;
        g.__or3PaneAppsRegistry = new Map();
        g.__or3MultiPaneApi = undefined;
    });

    // Startup may restore a tab before its plugin registers. Keeping chat mode
    // would display unrelated content beneath the restored app's tab title.
    it('retains a restored app and record while its registration is pending', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane();
        await multiPane.setPaneApp(0, 'pending-plugin', { recordId: 'saved-record' });
        expect(multiPane.panes.value[0]).toMatchObject({
            mode: 'pending-plugin', documentId: 'saved-record', threadId: '', messages: [],
        });
    });

    it('creates a new pane for a registered app', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'todo',
            label: 'Todo App',
            component: { name: 'TodoPane', template: '<div>todo</div>' },
        });

        const multiPane = useMultiPane({ maxPanes: 3 });
        const initialLength = multiPane.panes.value.length;

        await multiPane.newPaneForApp('todo');

        expect(multiPane.panes.value.length).toBe(initialLength + 1);
        const newPane = multiPane.panes.value[multiPane.panes.value.length - 1];
        expect(newPane?.mode).toBe('todo');
        expect(newPane?.threadId).toBe('');
        expect(newPane?.documentId).toBeUndefined();
    });

    it('calls createInitialRecord and assigns documentId', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');

        const mockCreateRecord = vi.fn(async () => ({ id: 'record-123' }));
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'notes',
            label: 'Notes',
            component: { name: 'NotesPane', template: '<div>notes</div>' },
            createInitialRecord: mockCreateRecord,
        });

        const multiPane = useMultiPane();
        await multiPane.newPaneForApp('notes');

        expect(mockCreateRecord).toHaveBeenCalledTimes(1);
        const newPane = multiPane.panes.value[multiPane.panes.value.length - 1];
        expect(newPane?.documentId).toBe('record-123');
    });

    it('uses initialRecordId when provided and skips createInitialRecord', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');

        const mockCreateRecord = vi.fn(async () => ({ id: 'should-not-use' }));
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'crm',
            label: 'CRM',
            component: { name: 'CrmPane', template: '<div>crm</div>' },
            createInitialRecord: mockCreateRecord,
        });

        const multiPane = useMultiPane();
        await multiPane.newPaneForApp('crm', {
            initialRecordId: 'existing-123',
        });

        expect(mockCreateRecord).not.toHaveBeenCalled();
        const newPane = multiPane.panes.value[multiPane.panes.value.length - 1];
        expect(newPane?.documentId).toBe('existing-123');
    });

    it('does not create pane when limit reached', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'kanban',
            label: 'Kanban',
            component: { name: 'KanbanPane', template: '<div>kanban</div>' },
        });

        const multiPane = useMultiPane({ maxPanes: 2 });

        // Add one more pane to reach limit (starts with 1)
        multiPane.addPane();

        expect(multiPane.panes.value.length).toBe(2);
        expect(multiPane.canAddPane.value).toBe(false);

        await multiPane.newPaneForApp('kanban');

        // Should still be 2
        expect(multiPane.panes.value.length).toBe(2);
    });

    it('does not create panes while the display disallows multi-pane', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const allowMultiplePanes = ref(false);
        const multiPane = useMultiPane({
            maxPanes: 3,
            allowMultiplePanes,
        });

        expect(multiPane.canAddPane.value).toBe(false);
        multiPane.addPane();
        expect(multiPane.panes.value).toHaveLength(1);

        allowMultiplePanes.value = true;
        expect(multiPane.canAddPane.value).toBe(true);
        multiPane.addPane();
        expect(multiPane.panes.value).toHaveLength(2);
    });

    it('reacts to a profile/deployment pane-limit change', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const maxPanes = ref(2);
        const multiPane = useMultiPane({ maxPanes });

        multiPane.addPane();
        expect(multiPane.panes.value).toHaveLength(2);
        expect(multiPane.canAddPane.value).toBe(false);

        maxPanes.value = 3;
        expect(multiPane.canAddPane.value).toBe(true);
        multiPane.addPane();
        expect(multiPane.panes.value).toHaveLength(3);

        maxPanes.value = 1;
        expect(multiPane.canAddPane.value).toBe(false);
        // Lowering policy never destroys existing active panes.
        expect(multiPane.panes.value).toHaveLength(3);
    });

    it('does not create pane for unregistered app', async () => {
        const { useMultiPane } = await import('../useMultiPane');

        const multiPane = useMultiPane();
        const initialLength = multiPane.panes.value.length;

        await multiPane.newPaneForApp('nonexistent-app');

        expect(multiPane.panes.value.length).toBe(initialLength);
    });

    it('aborts pane creation when createInitialRecord throws', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');

        const mockCreateRecord = vi.fn(async () => {
            throw new Error('Database error');
        });
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'failing-app',
            label: 'Failing App',
            component: { name: 'FailingPane', template: '<div>fail</div>' },
            createInitialRecord: mockCreateRecord,
        });

        const multiPane = useMultiPane();
        const initialLength = multiPane.panes.value.length;

        await multiPane.newPaneForApp('failing-app');

        // Should not create pane on error
        expect(multiPane.panes.value.length).toBe(initialLength);
        expect(mockCreateRecord).toHaveBeenCalledTimes(1);
    });

    it('activates the newly created pane', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'calendar',
            label: 'Calendar',
            component: {
                name: 'CalendarPane',
                template: '<div>calendar</div>',
            },
        });

        const multiPane = useMultiPane();
        const initialIndex = multiPane.activePaneIndex.value;

        await multiPane.newPaneForApp('calendar');

        const newIndex = multiPane.panes.value.length - 1;
        expect(multiPane.activePaneIndex.value).toBe(newIndex);
        expect(multiPane.activePaneIndex.value).not.toBe(initialIndex);
    });

    it('handles createInitialRecord returning null', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');

        const mockCreateRecord = vi.fn(async () => null);
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'optional-record',
            label: 'Optional',
            component: {
                name: 'OptionalPane',
                template: '<div>optional</div>',
            },
            createInitialRecord: mockCreateRecord,
        });

        const multiPane = useMultiPane();
        const initialLength = multiPane.panes.value.length;

        await multiPane.newPaneForApp('optional-record');

        // Pane should still be created
        expect(multiPane.panes.value.length).toBe(initialLength + 1);
        const newPane = multiPane.panes.value[multiPane.panes.value.length - 1];
        expect(newPane?.documentId).toBeUndefined();
        expect(mockCreateRecord).toHaveBeenCalledTimes(1);
    });

    it('passes app definition to createInitialRecord', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');

        let capturedContext: any;
        const mockCreateRecord = vi.fn(async (ctx) => {
            capturedContext = ctx;
            return { id: 'test-id' };
        });
        const { registerPaneApp } = usePaneApps();

        const appDef = {
            id: 'test-app',
            label: 'Test App',
            component: { name: 'TestPane', template: '<div>test</div>' },
            postType: 'custom_post',
            createInitialRecord: mockCreateRecord,
        };

        registerPaneApp(appDef);

        const multiPane = useMultiPane();
        await multiPane.newPaneForApp('test-app');

        expect(capturedContext).toBeDefined();
        expect(capturedContext.app).toBeDefined();
        expect(capturedContext.app.id).toBe('test-app');
        expect(capturedContext.app.postType).toBe('custom_post');
    });

    it('assigns unique id to each pane', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        const { registerPaneApp } = usePaneApps();

        registerPaneApp({
            id: 'multi',
            label: 'Multi',
            component: { name: 'MultiPane', template: '<div>multi</div>' },
        });

        const multiPane = useMultiPane({ maxPanes: 5 });

        await multiPane.newPaneForApp('multi');
        await multiPane.newPaneForApp('multi');

        const ids = multiPane.panes.value.map((p) => p.id);
        const uniqueIds = new Set(ids);
        expect(uniqueIds.size).toBe(ids.length);
    });

    it('reserves pane capacity across concurrent app initialization', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        let resolveRecord!: (value: { id: string }) => void;
        const pendingRecord = new Promise<{ id: string }>((resolve) => {
            resolveRecord = resolve;
        });
        const createInitialRecord = vi.fn(() => pendingRecord);
        usePaneApps().registerPaneApp({
            id: 'slow-app',
            label: 'Slow App',
            component: { name: 'SlowPane', template: '<div>slow</div>' },
            createInitialRecord,
        });
        const multiPane = useMultiPane({ maxPanes: 2 });

        const first = multiPane.newPaneForApp('slow-app');
        const second = multiPane.newPaneForApp('slow-app');
        expect(multiPane.canAddPane.value).toBe(false);
        resolveRecord({ id: 'record-1' });
        await Promise.all([first, second]);

        expect(multiPane.panes.value).toHaveLength(2);
        expect(createInitialRecord).toHaveBeenCalledTimes(1);
    });
});

describe('useMultiPane - async ownership', () => {
    it('keeps server-rendered pane controllers local to their request', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        setGlobalMultiPaneApi(undefined);
        vi.stubGlobal('window', undefined);
        try {
            const html = await renderToString(createSSRApp({
                setup() {
                    const workspace = useMultiPane({ initialThreadId: 'rendered-chat' });
                    return () => h('div', workspace.panes.value[0]?.threadId);
                },
            }));
            expect(html).toContain('rendered-chat');
            expect(getGlobalMultiPaneApi()).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
            setGlobalMultiPaneApi(undefined);
        }
    });

    // Initializing an app or loading chat history must not replace a newer
    // selection, resurrect a disposed pane, or report failed creation as success.
    it.each(['chat', 'document', 'dispose', 'cancel'] as const)('ignores app initialization superseded by %s', async (operation) => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        let finish!: (record: { id: string }) => void;
        const handle = usePaneApps().registerPaneApp({ id: 'delayed-navigation', label: 'Delayed', component: {},
            createInitialRecord: () => new Promise(resolve => { finish = resolve; }) });
        const scope = effectScope();
        const panes = scope.run(() => useMultiPane({ loadMessagesFor: async () => [] }))!;
        let current = true;
        const pending = panes.setPaneApp(0, 'delayed-navigation', { isCurrent: () => current });
        if (operation === 'chat') await panes.setPaneThread(0, 'newer-chat');
        if (operation === 'document') panes.updatePane(0, { mode: 'doc', documentId: 'newer-doc' });
        if (operation === 'dispose') scope.stop();
        if (operation === 'cancel') current = false;
        const before = { ...panes.panes.value[0] };
        finish({ id: 'late-record' });
        await pending;
        expect(panes.panes.value[0]).toEqual(before);
        scope.stop(); handle.dispose();
    });

    it('does not replace a document with an older history load', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        let finish!: (messages: []) => void;
        const loadMessagesFor = vi.fn(() => new Promise<[]>(resolve => { finish = resolve; }));
        const panes = useMultiPane({ loadMessagesFor });
        const pending = panes.setPaneThread(0, 'slow-chat');
        await vi.waitFor(() => expect(loadMessagesFor).toHaveBeenCalledOnce());
        panes.updatePane(0, { mode: 'doc', documentId: 'newer-doc', threadId: '' });
        finish([]);
        await expect(pending).resolves.toBe(false);
        expect(panes.panes.value[0]).toMatchObject({ mode: 'doc', documentId: 'newer-doc' });
    });

    it('reports initialization failure without changing the pane', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const { usePaneApps } = await import('../usePaneApps');
        const handle = usePaneApps().registerPaneApp({ id: 'rejected-navigation', label: 'Rejected', component: {},
            createInitialRecord: async () => { throw new Error('Cannot create record'); } });
        const panes = useMultiPane({ loadMessagesFor: async () => [] });
        await expect(panes.setPaneApp(0, 'rejected-navigation')).rejects.toThrow('Cannot create record');
        expect(panes.panes.value[0]?.mode).toBe('chat');
        handle.dispose();
    });

    it('preserves a document pane when its final save fails', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const panes = useMultiPane({ loadMessagesFor: async () => [],
            onFlushDocument: async () => { throw new Error('Storage full'); } });
        panes.addPane();
        panes.updatePane(1, { mode: 'doc', documentId: 'unsaved-doc' });
        await expect(panes.closePane(1)).rejects.toThrow('Storage full');
        expect(panes.panes.value).toHaveLength(2);
        expect(panes.panes.value[1]?.documentId).toBe('unsaved-doc');
    });

    it('ignores a stale thread history load after a newer selection', async () => {
        let resolveFirst!: (value: any[]) => void;
        let resolveSecond!: (value: any[]) => void;
        const first = new Promise<any[]>((resolve) => {
            resolveFirst = resolve;
        });
        const second = new Promise<any[]>((resolve) => {
            resolveSecond = resolve;
        });
        const loadMessagesFor = vi.fn((threadId: string) =>
            threadId === 'thread-a' ? first : second
        );
        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane({ loadMessagesFor });

        const selectA = multiPane.setPaneThread(0, 'thread-a');
        const selectB = multiPane.setPaneThread(0, 'thread-b');
        resolveSecond([{ id: 'b', role: 'user', content: 'B' }]);
        await selectB;
        resolveFirst([{ id: 'a', role: 'user', content: 'A' }]);
        await selectA;

        expect(multiPane.panes.value[0]?.threadId).toBe('thread-b');
        expect(multiPane.panes.value[0]?.messages).toEqual([
            expect.objectContaining({ id: 'b', content: 'B' }),
        ]);
    });

    it('activates the replacement after the active middle pane closes', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane({ maxPanes: 3 });
        multiPane.addPane();
        multiPane.addPane();
        const replacement = multiPane.panes.value[2]!;
        multiPane.setActive(1);

        await multiPane.closePane(1);

        expect(multiPane.activePaneIndex.value).toBe(1);
        const activation = hookActionCalls
            .filter((entry) => entry.name === 'ui.pane.active:action')
            .at(-1);
        expect(activation?.payload).toEqual(
            expect.objectContaining({
                pane: replacement,
                index: 1,
                previousIndex: 1,
            })
        );
    });
});

describe('useMultiPane - paneWidths normalization', () => {
    beforeEach(() => {
        // Clean up registries and localStorage
        const g = globalThis as any;
        g.__or3PaneAppsRegistry = new Map();
        g.__or3MultiPaneApi = undefined;
        localStorage.clear();
    });

    it('truncates widths array when longer than pane count', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        
        const multiPane = useMultiPane({ 
            maxPanes: 5,
            storageKey: 'test-widths-truncate'
        });

        // Set up 3 panes
        multiPane.addPane();
        multiPane.addPane();
        
        const paneCount = multiPane.panes.value.length; // Should be 3
        
        // Manually inject extra widths
        multiPane.paneWidths.value = [300, 300, 300, 300, 300];
        
        // Trigger normalization via getPaneWidth
        multiPane.getPaneWidth(0);
        
        // Widths should now match pane count
        expect(multiPane.paneWidths.value.length).toBe(paneCount);
    });
});

describe('useMultiPane - message loading with validation', () => {
    beforeEach(() => {
        // Clean up registries
        const g = globalThis as any;
        g.__or3PaneAppsRegistry = new Map();
        g.__or3MultiPaneApi = undefined;
        // Reset modules to ensure fresh imports
        vi.resetModules();
    });

    it('skips invalid message rows without crashing', async () => {
        // Mock db with mixed valid/invalid messages
        vi.doUnmock('~/db/client');
        vi.doMock('~/db/client', () => ({
            getDb: () => ({
                messages: {
                    where: () => ({
                        between: () => ({
                            filter: () => ({
                                toArray: async () => [
                                    // Valid message
                                    {
                                        id: 'msg-1',
                                        role: 'user',
                                        content: 'Hello',
                                        deleted: false,
                                        index: 0,
                                    },
                                    // Invalid - no id
                                    {
                                        role: 'assistant',
                                        content: 'Hi',
                                        deleted: false,
                                    },
                                    // Invalid - no role
                                    {
                                        id: 'msg-3',
                                        content: 'Test',
                                        deleted: false,
                                    },
                                    // Valid message
                                    {
                                        id: 'msg-4',
                                        role: 'assistant',
                                        content: 'Valid response',
                                        deleted: false,
                                        index: 1,
                                    },
                                ],
                            }),
                        }),
                    }),
                },
            }),
        }));

        // Re-import to get the mocked version
        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane();

        // Load messages for a thread
        const messages = await multiPane.loadMessagesFor('thread-123');

        // Should only include the 2 valid messages
        expect(messages).toHaveLength(2);
        expect(messages[0]?.id).toBe('msg-1');
        expect(messages[1]?.id).toBe('msg-4');
    });

    it('skips deleted messages even if they pass initial filter', async () => {
        vi.doUnmock('~/db/client');
        vi.doMock('~/db/client', () => ({
            getDb: () => ({
                messages: {
                    where: () => ({
                        between: () => ({
                            filter: () => ({
                                toArray: async () => [
                                    {
                                        id: 'msg-1',
                                        role: 'user',
                                        content: 'Hello',
                                        deleted: false,
                                    },
                                    {
                                        id: 'msg-2',
                                        role: 'assistant',
                                        content: 'Response',
                                        deleted: true, // Should be skipped
                                    },
                                ],
                            }),
                        }),
                    }),
                },
            }),
        }));

        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane();

        const messages = await multiPane.loadMessagesFor('thread-456');

        expect(messages).toHaveLength(1);
        expect(messages[0]?.id).toBe('msg-1');
    });

    it('reloads the retried turn at the bottom without resurrecting its superseded pair', async () => {
        vi.doUnmock('~/db/client');
        vi.doMock('~/db/client', () => ({
            getDb: () => ({
                messages: {
                    where: () => ({
                        between: () => ({
                            filter: () => ({
                                toArray: async () => [
                                    { id: 'u1', role: 'user', content: 'retry me', index: 1, data: { superseded_by: 'u3' }, deleted: false },
                                    { id: 'a1', role: 'assistant', content: 'old answer', index: 2, data: { superseded_by: 'u3' }, deleted: false },
                                    { id: 'a2', role: 'assistant', content: 'later answer', index: 4, deleted: false },
                                    { id: 'u2', role: 'user', content: 'later turn', index: 3, deleted: false },
                                    { id: 'u3', role: 'user', content: 'retry me', index: 5, deleted: false },
                                    { id: 'a3', role: 'assistant', content: 'new answer', index: 6, deleted: false },
                                ],
                            }),
                        }),
                    }),
                },
            }),
        }));

        const { useMultiPane } = await import('../useMultiPane');
        const messages = await useMultiPane().loadMessagesFor('thread-retry');

        expect(messages.map((message) => message.id)).toEqual(['u2', 'a2', 'u3', 'a3']);
    });

    it('handles completely invalid data without crashing', async () => {
        vi.doUnmock('~/db/client');
        vi.doMock('~/db/client', () => ({
            getDb: () => ({
                messages: {
                    where: () => ({
                        between: () => ({
                            filter: () => ({
                                toArray: async () => [
                                    null,
                                    undefined,
                                    'not an object',
                                    123,
                                    { random: 'data' },
                                ],
                            }),
                        }),
                    }),
                },
            }),
        }));

        const { useMultiPane } = await import('../useMultiPane');
        const multiPane = useMultiPane();

        const messages = await multiPane.loadMessagesFor('thread-789');

        // All invalid, should return empty array
        expect(messages).toHaveLength(0);
    });
});

describe('useMultiPane - pane prompt cleanup', () => {
    beforeEach(() => {
        // Clean up registries
        const g = globalThis as any;
        g.__or3PaneAppsRegistry = new Map();
        g.__or3MultiPaneApi = undefined;
        // Reset modules
        vi.resetModules();
    });

    it('does not clear prompts for other panes when one closes', async () => {
        const { useMultiPane } = await import('../useMultiPane');
        const {
            setPanePendingPrompt,
            getPanePendingPrompt,
            setupPanePromptCleanup,
        } = await import('../usePanePrompt');

        // Setup cleanup
        setupPanePromptCleanup();

        const multiPane = useMultiPane({ maxPanes: 5 });

        // Add two panes
        multiPane.addPane();
        multiPane.addPane();

        const pane1Id = multiPane.panes.value[1]?.id;
        const pane2Id = multiPane.panes.value[2]?.id;

        // Set pending prompts for both
        setPanePendingPrompt(pane1Id!, 'prompt-1');
        setPanePendingPrompt(pane2Id!, 'prompt-2');

        // Close first added pane
        await multiPane.closePane(1);

        // First pane's prompt should be cleared
        expect(getPanePendingPrompt(pane1Id!)).toBeUndefined();

        // Second pane's prompt should remain
        expect(getPanePendingPrompt(pane2Id!)).toBe('prompt-2');
    });
});
