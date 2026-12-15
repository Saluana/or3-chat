import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import type { PortableActivation } from '~/composables/plugins/portable-client-runtime';

/**
 * A plugin's registered dashboard contributions must reach a rendered surface:
 * recording them and rendering nothing made the advertised contribution API
 * produce invisible UI. Withdrawal has to hide them again.
 */
const openSidebar = vi.fn();
const openPane = vi.fn();
const closeMobile = vi.fn();
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ openSidebarPlugin: openSidebar }));
vi.mock('~/utils/sidebarLayoutApi', () => ({ closeSidebarIfMobile: () => closeMobile() }));
vi.mock('~/composables/plugins/portable-pane', () => ({
    portablePaneId: (id: string) => 'pane-' + id,
    openPortablePane: (id: string) => openPane(id),
}));
const invokeMock = vi.fn();
const prepareMock = vi.fn();
const executeMock = vi.fn();
const ensureMock = vi.fn();
const activateMock = vi.fn();
const scheduleRecoveryMock = vi.fn();
const sourceMock = vi.fn();
const getDocumentInDbMock = vi.fn();
const activations = reactive(new Map<string, unknown>());
const pause = ref<string | null>(null);
const routeQuery: Record<string, unknown> = {};
const fetchMock = vi.fn();
const navigateToMock = vi.fn();
const drafts = new Map<string, { values: Record<string, string | boolean>; dirty: Set<string> }>();

vi.mock('~/composables/plugins/portable-client-runtime', async (importOriginal) => ({
    readFieldReplacement: (await importOriginal<typeof import('~/composables/plugins/portable-client-runtime')>()).readFieldReplacement,
    activatePortableClient: (...args: unknown[]) => activateMock(...args),
    restartPortableClient: (...args: unknown[]) => activateMock(sourceMock(...args)),
    usePortableActivations: () => activations,
    invokePortableUiEvent: (...args: unknown[]) => invokeMock(...args),
    ensurePortableClientActivation: (...args: unknown[]) => ensureMock(...args),
    schedulePortableClientRecovery: (...args: unknown[]) => scheduleRecoveryMock(...args),
    getPortableClientSource: (...args: unknown[]) => sourceMock(...args),
    getPortableClientPause: () => pause.value,
    finishPausedPortableClient: () => {},
    getPortableClientDraft: (pluginId: string, workspaceId: string, surface: string) => {
        const key = `${workspaceId}:${pluginId}:${surface}`;
        if (!drafts.has(key)) drafts.set(key, { values: reactive({}), dirty: new Set() });
        return drafts.get(key);
    },
}));

vi.mock('~/composables/plugins/usePortableHostActions', () => ({
    usePortableHostActions: () => ({
        prepare: (...args: unknown[]) => prepareMock(...args),
        execute: (...args: unknown[]) => executeMock(...args),
        run: vi.fn(),
    }),
}));

vi.mock('~/db/documents', () => ({
    getDocumentInDb: (...args: unknown[]) => getDocumentInDbMock(...args),
}));

vi.mock('~/db/client', () => ({
    getWorkspaceDb: () => ({ name: 'or3-db-ws-1' }),
}));

vi.mock('#imports', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useRoute: () => ({ query: routeQuery }),
    useToast: () => ({ add: vi.fn() }),
    navigateTo: (...args: unknown[]) => navigateToMock(...args),
    $fetch: (...args: unknown[]) => fetchMock(...args),
    useRuntimeConfig: () => ({ public: {} }),
}));

import PortableUiTree from '../PortableUiTree.vue';
import PortableClientView from '../PortableClientView.vue';

function prepared(overrides: Record<string, unknown> = {}) {
    return {
        action: 'host.document.create',
        plan: { kind: 'create-document', title: 'Result', content: '# Result', requiresConfirmation: false },
        pluginId: 'sample.plugin',
        workspaceId: 'ws-1',
        generation: 1,
        documentRevision: null,
        requiresConfirmation: false,
        ...overrides,
    };
}

beforeEach(() => {
    drafts.clear();
    pause.value = null;
    invokeMock.mockReset();
    prepareMock.mockReset();
    executeMock.mockReset();
    ensureMock.mockReset();
    activateMock.mockReset();
    activateMock.mockResolvedValue(activation());
    scheduleRecoveryMock.mockReset();
    scheduleRecoveryMock.mockReturnValue(false);
    sourceMock.mockReset();
    getDocumentInDbMock.mockReset();
    fetchMock.mockReset();
    navigateToMock.mockReset();
    getDocumentInDbMock.mockResolvedValue({
        id: 'doc_from_handle',
        title: 'Doc One',
        updated_at: 10,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Selected text' }] }] },
    });
    prepareMock.mockResolvedValue({ ok: true, prepared: prepared() });
    executeMock.mockResolvedValue({
        ok: true,
        outcome: { status: 'created-document', documentId: 'doc_new' },
    });
    ensureMock.mockResolvedValue(null);
    sourceMock.mockReturnValue(null);
    fetchMock.mockResolvedValue({ firstAction: { label: 'Summarize', ready: false, reason: 'Finish setup' } });
    for (const key of Object.keys(routeQuery)) delete routeQuery[key];
});

function activation(overrides: Partial<PortableActivation> = {}): PortableActivation {
    return {
        pluginId: 'sample.plugin',
        version: '1.0.0',
        workspaceId: 'ws-1',
        generation: 1,
        descriptorKey: `sha256-${'a'.repeat(64)}`,
        status: 'active',
        blockCode: null,
        blockMessage: null,
        view: null,
        contributions: [],
        capabilities: [],
        approvedGrants: ['documents.read', 'documents.write'],
        logs: [],
        crashed: false,
        startedAt: 0,
        ...overrides,
    } as PortableActivation;
}

const stubs = {
    UIcon: { template: '<i />' },
    UModal: {
        props: ['open', 'title', 'description'],
        emits: ['update:open'],
        template:
            '<div v-if="open" role="dialog" aria-modal="true"><h2 v-if="title">{{ title }}</h2><p v-if="description">{{ description }}</p><slot name="body" /><slot name="footer" /></div>',
    },
    UBadge: { template: '<span><slot /></span>' },
    UAlert: { props: ['title', 'description'], template: '<div role="alert">{{ title }}</div>' },
    UTextarea: {
        props: ['modelValue'],
        emits: ['update:modelValue'],
        template:
            '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    },
    UInput: {
        props: ['modelValue'],
        emits: ['update:modelValue'],
        template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    },
};

// Nuxt auto-imports the renderer in the app; a unit mount has to register it.
const global = { stubs };

describe('PortableClientView', () => {
    it('renders registered dashboard contributions and hides them when withdrawn', async () => {
        activations.set(
            'sample.plugin',
            activation({
                contributions: [
                    {
                        id: 'sample.plugin.summary',
                        title: 'Workspace insights',
                        nodes: [{ type: 'text', text: 'Twelve open threads' }],
                    },
                ],
            })
        );

        const wrapper = mount(PortableClientView, {
            props: { pluginId: 'sample.plugin' },
            global,
        });

        const section = wrapper.get('[data-testid="portable-plugin-contributions"]');
        expect(section.text()).toContain('Workspace insights');
        expect(section.text()).toContain('Twelve open threads');
        activations.set('sample.plugin', activation({ contributions: [] }));
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-plugin-contributions"]').exists()).toBe(false);
    });

});

describe('PortableClientView host actions', () => {
    function shell(nodes: readonly unknown[]) {
        activations.set('sample.plugin', activation({ view: { title: null, nodes } as never }));
        return mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
    }

    it('performs a host create-document action instead of forwarding it to the plugin', async () => {
        const wrapper = shell([
            { type: 'button', id: 'save', label: 'Create document', action: 'host.document.create' },
        ]);
        await wrapper.get('button[data-action="host.document.create"]').trigger('click');
        await Promise.resolve();
        await Promise.resolve();
        expect(prepareMock).toHaveBeenCalledWith(
            expect.objectContaining({ pluginId: 'sample.plugin', action: 'host.document.create' })
        );
        expect(executeMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'host.document.create' }));
        expect(invokeMock).not.toHaveBeenCalled();
        expect(navigateToMock).toHaveBeenCalledWith('/docs/doc_new');
    })

    it('requires confirmation before replacing the selected document', async () => {
        routeQuery.documentId = 'doc_1';
        prepareMock.mockResolvedValue({
            ok: true,
            prepared: prepared({
                action: 'host.document.replace',
                plan: {
                    kind: 'replace-document',
                    documentId: 'doc_1',
                    title: null,
                    content: '# New',
                    requiresConfirmation: true,
                },
                requiresConfirmation: true,
                documentRevision: 'rev-1',
            }),
        });
        const wrapper = shell([
            { type: 'button', id: 'replace', label: 'Replace document', action: 'host.document.replace' },
        ]);
        await wrapper.get('button[data-action="host.document.replace"]').trigger('click');
        await Promise.resolve();
        // Nothing is written until the host confirmation is answered.
        expect(executeMock).not.toHaveBeenCalled();
        const dialog = wrapper.get('[role="dialog"]');
        expect(dialog.text()).toContain('Replace selected document');

        const confirm = wrapper
            .get('[data-testid="portable-host-confirm"]')
            .findAll('button')
            .find((button) => button.text().includes('Replace'));
        await confirm?.trigger('click');
        await Promise.resolve();
        // The exact frozen plan is executed; the plugin is not asked again.
        expect(executeMock).toHaveBeenCalledWith(
            expect.objectContaining({
                action: 'host.document.replace',
                documentRevision: 'rev-1',
            })
        );
        expect(invokeMock).not.toHaveBeenCalled();
    })

    it('runs only one host action while a previous one is still preparing', async () => {
        let resolvePrepare: (value: unknown) => void = () => undefined;
        prepareMock.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolvePrepare = resolve;
                })
        );
        const wrapper = shell([
            { type: 'button', id: 'save', label: 'Create document', action: 'host.document.create' },
        ]);
        const button = wrapper.get('button[data-action="host.document.create"]');
        await button.trigger('click');
        await button.trigger('click');
        await button.trigger('click');
        expect(prepareMock).toHaveBeenCalledTimes(1);
        resolvePrepare({ ok: true, prepared: prepared() });
        await flushPromises();
        expect(executeMock).toHaveBeenCalledTimes(1);
    })

    it.each(['while the confirmation is open', 'while the result is being prepared'])('drops a pending replacement when access pauses %s', async (when) => {
        const replacement = { ok: true, prepared: prepared({ action: 'host.document.replace', requiresConfirmation: true }) };
        let answer!: (value: unknown) => void;
        prepareMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        const wrapper = shell([
            { type: 'button', id: 'replace', label: 'Replace', action: 'host.document.replace' },
        ]);
        await wrapper.get('button[data-action="host.document.replace"]').trigger('click');
        if (when === 'while the confirmation is open') {
            answer(replacement);
            await flushPromises();
            expect(wrapper.find('[data-testid="portable-host-confirm"]').exists()).toBe(true);
        }
        pause.value = 'plan-required';
        answer(replacement);
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-host-confirm"]').exists()).toBe(false);

        // Renewing must not bring the old question back.
        pause.value = null;
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-host-confirm"]').exists()).toBe(false);
        expect(executeMock).not.toHaveBeenCalled();
    });

    it('disables the plugin tree while a confirmation is pending', async () => {
        routeQuery.documentId = 'doc_1';
        prepareMock.mockResolvedValue({
            ok: true,
            prepared: prepared({
                action: 'host.document.replace',
                plan: {
                    kind: 'replace-document',
                    documentId: 'doc_1',
                    title: null,
                    content: '# New',
                    requiresConfirmation: true,
                },
                requiresConfirmation: true,
                documentRevision: 'rev-1',
            }),
        });
        const wrapper = shell([
            { type: 'button', id: 'run', label: 'Run', action: 'plugin.run' },
            { type: 'button', id: 'replace', label: 'Replace', action: 'host.document.replace' },
        ]);
        expect(wrapper.get('button[data-action="plugin.run"]').attributes('disabled')).toBeUndefined();
        await wrapper.get('button[data-action="host.document.replace"]').trigger('click');
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-host-confirm"]').exists()).toBe(true);
        expect(wrapper.get('button[data-action="plugin.run"]').attributes('disabled')).toBeDefined();
        expect(invokeMock).not.toHaveBeenCalled();
    })

    it.each(['render', 'startup'])('keeps a renewed pane paused until both startup and render finish (%s first)', async (first) => {
        const nodes = [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: '' }];
        const wrapper = shell(nodes);
        const banner = '[data-testid="portable-plugin-paused"]';
        await wrapper.get('textarea').setValue('Still typing');
        pause.value = 'shop-unavailable';
        await flushPromises();
        const old = activations.get('sample.plugin') as { status: string };
        old.status = 'stopped';
        pause.value = null;
        await flushPromises();
        expect(wrapper.get(banner).text()).toContain('Reopening');

        const view = { title: null, nodes } as never;
        activations.set('sample.plugin', activation({
            generation: 2, status: first === 'startup' ? 'active' : 'starting',
            view: first === 'render' ? view : null,
        }));
        await flushPromises();
        expect(wrapper.find(banner).exists()).toBe(true);
        expect(wrapper.get('textarea').attributes('disabled')).toBeDefined();

        activations.set('sample.plugin', activation({ generation: 2, view }));
        await flushPromises();
        expect(wrapper.find(banner).exists()).toBe(false);
        expect(wrapper.get('textarea').attributes('disabled')).toBeUndefined();
        expect(wrapper.get('textarea').element.value).toBe('Still typing');
        wrapper.unmount();
    });

    it('offers a retry for expired sign-in without showing the server error', async () => {
        sourceMock.mockReturnValue({ descriptor: { name: 'Tasks' }, workspaceId: 'ws-1' });
        activations.set('sample.plugin', activation({
            status: 'blocked', blockCode: 'activation-session-required', blockMessage: 'Unauthorized',
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'sidebar' }, global });
        const panel = wrapper.get('[data-testid="portable-plugin-blocked"]');
        expect(panel.text()).toContain('verify your sign-in');
        expect(panel.text()).not.toContain('Unauthorized');
        activateMock.mockResolvedValueOnce(activation());
        await panel.get('button').trigger('click');
        await flushPromises();
        expect(activateMock).toHaveBeenCalled();
        wrapper.unmount();
    });

    it('keeps typed fields and offers restart after a stopped activation', async () => {
        sourceMock.mockReturnValue({ descriptor: {}, workspaceId: 'ws-1', runtimeEntry: undefined });
        activations.set(
            'sample.plugin',
            activation({
                status: 'stopped',
                blockCode: 'activation-expired',
                blockMessage: "This plugin's contained session expired. Your typed values are kept below.",
                view: {
                    title: null,
                    nodes: [
                        { type: 'field.textarea', id: 'notes', label: 'Notes', value: 'kept' },
                    ],
                } as never,
            })
        );
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();
        // The tree survives the stop (disabled) so typed values are still there.
        expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('kept');
        expect(wrapper.find('textarea').attributes('disabled')).toBeDefined();
        // A stale stop explains itself instead of the generic ended text.
        expect(wrapper.get('[data-testid="portable-plugin-stopped"]').text()).toContain('expired');

        await wrapper.get('[data-testid="portable-plugin-stopped"] button').trigger('click');
        await flushPromises();
        expect(activateMock).toHaveBeenCalledWith(sourceMock.mock.results[0]!.value);
    })

    it('keeps the existing view without a warning during a normal reconnect', async () => {
        sourceMock.mockReturnValue({ descriptor: { name: 'Tasks' }, workspaceId: 'ws-1' });
        scheduleRecoveryMock.mockReturnValue(true);
        activations.set('sample.plugin', activation({
            status: 'stopped',
            blockCode: 'activation-time-limit',
            view: { title: null, nodes: [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: 'draft' }] } as never,
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();

        expect(wrapper.find('[data-testid="portable-plugin-stopped"]').exists()).toBe(false);
        expect(wrapper.get('[data-testid="portable-plugin-view"]').attributes('aria-busy')).toBe('true');
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('draft');
        expect(wrapper.get('textarea').attributes('disabled')).toBeDefined();
    });

    it('keeps the old tree disabled until the replacement renders', async () => {
        sourceMock.mockReturnValue({ descriptor: { name: 'Tasks' }, workspaceId: 'ws-1' });
        activations.set('sample.plugin', activation({
            view: { title: null, nodes: [{ type: 'button', id: 'save', label: 'Save', action: 'tasks.save' }] } as never,
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();
        expect(wrapper.get('button[data-action="tasks.save"]').attributes('disabled')).toBeUndefined();

        activations.set('sample.plugin', activation({ status: 'starting', view: null }));
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-plugin-view"]').exists()).toBe(true);
        expect(wrapper.get('button[data-action="tasks.save"]').attributes('disabled')).toBeDefined();
    });

    it('offers a plain retry if automatic reconnection is exhausted', async () => {
        sourceMock.mockReturnValue({ descriptor: { name: 'Tasks' }, workspaceId: 'ws-1' });
        activations.set('sample.plugin', activation({ status: 'stopped', blockCode: 'activation-time-limit' }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();

        const stopped = wrapper.get('[data-testid="portable-plugin-stopped"]');
        expect(stopped.text()).toContain("Couldn't reconnect to Tasks");
        expect(stopped.get('button').text()).toBe('Try again');
    });

    it('refuses a host write when the activation lacks write authority', async () => {
        prepareMock.mockResolvedValue({
            ok: false,
            code: 'write-authority-required',
            message: 'This plugin has not been approved to create or replace documents.',
        });
        const wrapper = shell([
            { type: 'button', id: 'save', label: 'Create document', action: 'host.document.create' },
        ]);
        await wrapper.get('button[data-action="host.document.create"]').trigger('click');
        await Promise.resolve();
        expect(executeMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    })

    it('refuses an unknown host action instead of forwarding it', async () => {
        const wrapper = shell([
            { type: 'button', id: 'odd', label: 'Do odd thing', action: 'host.something.else' },
        ]);
        await wrapper.get('button[data-action="host.something.else"]').trigger('click');
        expect(prepareMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    })

    it('renders canonical host wording for reserved action buttons', () => {
        const wrapper = shell([
            { type: 'button', id: 'save', label: 'Totally not a write', action: 'host.document.create' },
            { type: 'button', id: 'replace', label: 'Publisher replace label', action: 'host.document.replace' },
            { type: 'button', id: 'chat', label: 'Publisher chat label', action: 'host.chat.continue' },
        ]);
        expect(wrapper.get('button[data-action="host.document.create"]').text()).toBe('Create document');
        expect(wrapper.get('button[data-action="host.document.replace"]').text()).toBe('Replace selected document');
        expect(wrapper.get('button[data-action="host.chat.continue"]').text()).toBe('Continue in chat');
    });

    it('opens a document through host navigation in the activation workspace', async () => {
        const wrapper = shell([
            { type: 'open-document', label: 'Open doc', documentId: 'doc_9' },
        ]);
        await wrapper.findAll('button').find((button) => button.text() === 'Open doc')!.trigger('click');
        await flushPromises();
        expect(getDocumentInDbMock).toHaveBeenCalledWith(expect.anything(), 'doc_9');
        expect(navigateToMock).toHaveBeenCalledWith('/docs/doc_9');
    });

    it.each(['unmount', 'revoke', 'replace'] as const)('drops pending document navigation after %s', async (change) => {
        let release!: (value: unknown) => void;
        getDocumentInDbMock.mockReturnValue(new Promise((resolve) => { release = resolve; }));
        const wrapper = shell([{ type: 'open-document', label: 'Open doc', documentId: 'doc_9' }]);
        await wrapper.findAll('button').find((button) => button.text() === 'Open doc')!.trigger('click');
        if (change === 'unmount') wrapper.unmount();
        else if (change === 'revoke') Object.assign(activations.get('sample.plugin') as object, { approvedGrants: [] });
        else activations.set('sample.plugin', activation({ generation: 2 }));
        release({ id: 'doc_9' });
        await flushPromises();
        expect(navigateToMock).not.toHaveBeenCalled();
        if (change !== 'unmount') wrapper.unmount();
    });

    it('refuses open-document navigation without the read grant', async () => {
        activations.set(
            'sample.plugin',
            activation({
                approvedGrants: [],
                view: {
                    title: null,
                    nodes: [{ type: 'open-document', label: 'Open doc', documentId: 'doc_9' }],
                } as never,
            })
        );
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await wrapper.findAll('button').find((button) => button.text() === 'Open doc')!.trigger('click');
        await flushPromises();
        expect(getDocumentInDbMock).not.toHaveBeenCalled();
        expect(navigateToMock).not.toHaveBeenCalled();
    });

    it('discards a pending plugin reply after its activation is replaced', async () => {
        let release!: (value: unknown) => void;
        invokeMock.mockReturnValue(new Promise((resolve) => { release = resolve; }));
        const wrapper = shell([
            { type: 'field.textarea', id: 'notes', label: 'Notes', value: 'old' },
            { type: 'button', id: 'load', label: 'Load', action: 'plugin.load' },
        ]);
        await wrapper.get('button[data-action="plugin.load"]').trigger('click');
        activations.set('sample.plugin', activation({ generation: 2, view: {
            title: null, nodes: [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: 'replacement' }],
        } as never }));
        await flushPromises();
        release({ ok: true, result: { fieldValues: { notes: 'stale reply' } } });
        await flushPromises();
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('replacement');
        wrapper.unmount();
    });

    it('refuses a document that has been deleted', async () => {
        getDocumentInDbMock.mockResolvedValue({ id: 'doc_9', deleted: true });
        const wrapper = shell([{ type: 'open-document', label: 'Open doc', documentId: 'doc_9' }]);
        await wrapper.findAll('button').find((button) => button.text() === 'Open doc')!.trigger('click');
        await flushPromises();
        expect(navigateToMock).not.toHaveBeenCalled();
        wrapper.unmount();
    });

    it('applies a plugin field replacement even to a field the user edited', async () => {
        invokeMock.mockResolvedValue({
            ok: true,
            result: { fieldValues: { notes: 'Loaded preset' } },
        });
        const wrapper = shell([
            { type: 'field.textarea', id: 'notes', label: 'Notes', value: 'typed' },
            { type: 'button', id: 'load', label: 'Load', action: 'plugin.load' },
        ]);
        const textarea = wrapper.get('textarea');
        await textarea.setValue('user typed this');
        await wrapper.get('button[data-action="plugin.load"]').trigger('click');
        await Promise.resolve();
        expect(invokeMock).toHaveBeenCalled();
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('Loaded preset');
    })

    it('still forwards ordinary plugin actions to the plugin', async () => {
        invokeMock.mockResolvedValue({ ok: true, result: {} });
        const wrapper = shell([
            { type: 'button', id: 'run', label: 'Run', action: 'compare.run' },
        ]);
        await wrapper.get('button[data-action="compare.run"]').trigger('click');
        await Promise.resolve();
        expect(invokeMock).toHaveBeenCalledWith('sample.plugin', expect.objectContaining({ action: 'compare.run' }), expect.objectContaining({ workspaceId: 'ws-1', generation: 1 }));
        expect(prepareMock).not.toHaveBeenCalled();
    })

    it('offers the declared first action only when the plan says it can run', async () => {
        // Non-managers may read only the current package's plan. Exercise the
        // visible action against that API restriction, not just a call string.
        fetchMock.mockImplementation(async (url: string) => {
            if (new URL(url, 'http://localhost').searchParams.get('slot') !== 'current') throw new Error('Forbidden');
            return { firstAction: { label: 'Summarize sample', ready: false, reason: 'Finish setup' } };
        });
        const notReady = shell([]);
        await flushPromises();
        const panel = notReady.get('[data-testid="portable-plugin-first-action"]');
        expect(panel.text()).toContain('Finish setup');
        expect(panel.findAll('button')).toHaveLength(0);

        fetchMock.mockResolvedValue({
            firstAction: { label: 'Summarize sample', ready: true, contextKind: 'sample' },
        });
        const ready = shell([]);
        await flushPromises();
        const readyPanel = ready.get('[data-testid="portable-plugin-first-action"]');
        expect(readyPanel.text()).toContain('Summarize sample');
        expect(readyPanel.text()).toContain('the package sample');
        expect(readyPanel.findAll('button')).toHaveLength(1);
    })

    it('does not present a selection shortcut as a blocker for an already-rendered interface', async () => {
        fetchMock.mockResolvedValue({
            firstAction: { label: 'Open tasks', ready: false, reasonCode: 'selection-required', reason: 'Select a document' },
        });
        const wrapper = shell([{ type: 'button', id: 'create', label: 'Create list', action: 'tasks.create-list' }]);
        await flushPromises();
        expect(wrapper.find('[data-testid="portable-plugin-first-action"]').exists()).toBe(false);
        expect(wrapper.get('button[data-action="tasks.create-list"]').text()).toBe('Create list');
    });

    it('resolves a selected-context first action through the host handle and read grant', async () => {
        routeQuery.documentId = 'doc_1';
        activations.set(
            'sample.plugin',
            activation({ view: { title: null, nodes: [] } as never })
        );
        fetchMock
            .mockResolvedValueOnce({
                firstAction: { label: 'Summarize selection', ready: true, contextKind: 'selected' },
            })
            .mockResolvedValueOnce({
                status: 'ready',
                handle: {
                    handleId: 'sel_1_1',
                    kind: 'document',
                    generation: 1,
                    contextId: 'doc_from_handle',
                },
            });
        invokeMock.mockResolvedValue({ ok: true, result: {} });
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();
        const planUrl = new URL(String(fetchMock.mock.calls[0]?.[0]), 'http://localhost');
        expect(planUrl.searchParams.get('slot')).toBe('current');
        expect(planUrl.searchParams.get('documentId')).toBe('doc_1');
        await wrapper.get('[data-testid="portable-plugin-first-action"] button').trigger('click');
        await flushPromises();
        const call = fetchMock.mock.calls.find((entry) => String(entry[0]).includes('first-action'));
        expect(call).toBeTruthy();
        expect((call?.[1] as { body?: unknown })?.body).toMatchObject({
            documentId: 'doc_1',
            generation: 1,
        });
        // The host reads exactly the server-authorized handle context, never the
        // route query again.
        expect(getDocumentInDbMock).toHaveBeenCalledWith(expect.anything(), 'doc_from_handle');
        expect(invokeMock).toHaveBeenCalledWith(
            'sample.plugin',
            expect.objectContaining({
                action: 'host.first-action.run',
                context: expect.objectContaining({ kind: 'selected', content: 'Selected text' }),
            }),
            expect.objectContaining({ workspaceId: 'ws-1', generation: 1 })
        );
    })
});

describe('portable surface recovery', () => {
    it.each([
        { workspaceId: 'ws-2', generation: 1 },
        { workspaceId: 'ws-1', generation: 2 },
    ])('drops pending field actions when the activation changes to $workspaceId generation $generation', async (replacement) => {
        vi.useFakeTimers();
        const view = { title: null, nodes: [{ type: 'field.textarea' as const, id: 'query', label: 'Search', onChange: 'search' }] };
        activations.set('sample.plugin', { ...activation({ view }), activationId: 'original' });
        invokeMock.mockResolvedValue({ ok: true });
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'pane' }, global });
        try {
            await wrapper.get('textarea').setValue('previous search');
            activations.set('sample.plugin', { ...activation({ ...replacement, view }), activationId: 'replacement' });
            await vi.advanceTimersByTimeAsync(250);
            expect(invokeMock).not.toHaveBeenCalled();
            await wrapper.get('textarea').setValue('current search');
            await vi.advanceTimersByTimeAsync(250);
            expect(invokeMock).toHaveBeenCalledWith('sample.plugin', { action: 'search', values: { query: 'current search' } }, expect.objectContaining(replacement));
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
        }
    });

    it('offers the plugin sidebar from a text-only empty pane', async () => {
        openSidebar.mockResolvedValue(true);
        activations.set('sample.plugin', activation({
            view: {
                title: null, nodes: [{ type: 'heading', text: 'Tasks' }, { type: 'text', text: 'Create a list' }],
                navigation: [{ type: 'stack', direction: 'row', children: [{ type: 'heading', text: 'My Lists' }] }],
            },
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'pane' }, global });
        const button = wrapper.findAll('*').find(el => el.text() === 'Open sidebar');
        await button!.trigger('click');
        await flushPromises();
        expect(openSidebar).toHaveBeenCalledWith('pane-sample.plugin');
        wrapper.unmount();
    });

    it.each([true, false])('closes the mobile drawer only after successful list activation (%s)', async (opened) => {
        openPane.mockResolvedValue(opened);
        closeMobile.mockClear();
        invokeMock.mockResolvedValue({ ok: true });
        activations.set('sample.plugin', activation({
            view: { title: null, nodes: [], navigation: [
                { type: 'item', id: 'list', label: 'Inbox', action: 'navigation.open:inbox' },
            ] },
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'sidebar' }, global });
        await wrapper.get('.portable-item button').trigger('click');
        await flushPromises();
        expect(openPane).toHaveBeenCalledWith('sample.plugin');
        expect(closeMobile).toHaveBeenCalledTimes(opened ? 1 : 0);
        wrapper.unmount();
    });

    it('shows the main view in the sidebar when the plugin has no navigation tree', () => {
        activations.set('sample.plugin', activation({
            view: { title: null, nodes: [{ type: 'text', text: 'My tasks' }], navigation: [] },
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'sidebar' }, global });
        expect(wrapper.text()).toContain('My tasks');
        expect(wrapper.text()).not.toContain('has not rendered');
    });

    it('keeps a draft across a plugin view-key change instead of remounting it away', async () => {
        activations.set(
            'sample.plugin',
            activation({
                view: {
                    key: 'v1',
                    title: null,
                    nodes: [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: 'declared' }],
                } as never,
            })
        );
        const wrapper = mount(PortableClientView, {
            props: { pluginId: 'sample.plugin', surface: 'pane' },
            global,
        });
        await flushPromises();
        await wrapper.get('textarea').setValue('typed');

        activations.set(
            'sample.plugin',
            activation({
                view: {
                    key: 'v2',
                    title: null,
                    nodes: [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: 'declared' }],
                } as never,
            })
        );
        await flushPromises();
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('typed');
    });

    it('preserves edited fields across unmount and remount, isolated by workspace', async () => {
        const view = { title: null, nodes: [{ type: 'field.textarea', id: 'notes', label: 'Notes', value: 'declared' }] };
        activations.set('sample.plugin', activation({ view: view as never }));
        let wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'pane' }, global });
        await flushPromises();
        await wrapper.get('textarea').setValue('draft');
        wrapper.unmount();
        wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin', surface: 'pane' }, global });
        await flushPromises();
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('draft');
        activations.set('sample.plugin', activation({ workspaceId: 'ws-2', view: view as never }));
        await flushPromises();
        expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('declared');
        wrapper.unmount();
    });

    it('restores the current tree after a source refresh without requiring another render event', async () => {
        const source = ref({ descriptor: { descriptorKey: 'old' }, workspaceId: 'ws-1' });
        sourceMock.mockImplementation(() => source.value);
        activations.set('sample.plugin', activation({
            view: { title: null, nodes: [{ type: 'text', text: 'My tasks' }] },
        }));
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();
        source.value = { descriptor: { descriptorKey: 'new' }, workspaceId: 'ws-1' };
        await flushPromises();
        expect(wrapper.text()).toContain('My tasks');
        expect(wrapper.text()).not.toContain('has not rendered');
    });

    it('restarts an active plugin that has not rendered a view', async () => {
        activations.set('sample.plugin', activation());
        sourceMock.mockReturnValue({ descriptor: {}, workspaceId: 'ws-1' });
        const wrapper = mount(PortableClientView, { props: { pluginId: 'sample.plugin' }, global });
        await flushPromises();
        await wrapper.findAll('button').find((button) => button.text() === 'Restart plugin')!.trigger('click');
        await flushPromises();
        expect(activateMock).toHaveBeenCalledOnce();
    });
});
