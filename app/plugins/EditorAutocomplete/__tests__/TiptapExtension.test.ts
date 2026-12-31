import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed } from 'vue';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extensions/placeholder';
import { AutocompleteExtension } from '../TiptapExtension';
import AutocompleteState from '../state';
import { state as globalState } from '~/state/global';
import { testRuntimeConfig } from '~~/tests/setup';
import Dexie from 'dexie';
import { evictWorkspaceDb, getDb, setActiveWorkspaceDb } from '~/db/client';
import { setKvByName } from '~/db/kv';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { DOCUMENT_AI_SETTINGS_KEY } from '~/composables/documents/useDocumentAiSettings';
import { forgetFastModel } from '~/utils/fast-model';

const { openRouterStream, session } = vi.hoisted(() => ({
    openRouterStream: vi.fn(),
    session: { signedIn: false, connected: false },
}));

vi.mock('~/core/auth/useUserApiKey', () => ({ useUserApiKey: () => ({ apiKey: computed(() => globalState.value.openrouterKey), connected: computed(() => session.connected) }) }));
vi.mock('~/utils/chat/openrouterStream', () => ({ openRouterStream }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    getCachedSessionContext: () => session.signedIn ? { user: { id: 'autocomplete-user' } } : null,
}));

let editor: Editor | undefined;

afterEach(() => {
    editor?.destroy();
    editor = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    openRouterStream.mockReset();
    globalState.value.openrouterKey = null;
    localStorage.removeItem('openrouter_api_key');
    session.signedIn = false; session.connected = false;
    testRuntimeConfig.value.public.ssrAuthEnabled = true;
    testRuntimeConfig.value.public.openRouter.hasInstanceKey = false;
    testRuntimeConfig.value.public.openRouter.requireUserKey = false;
});

function makeEditor() {
    const element = document.createElement('div');
    document.body.appendChild(element);
    editor = new Editor({
        element,
        extensions: [
            StarterKit,
            Placeholder.configure({ placeholder: 'Write something…' }),
            AutocompleteExtension,
        ],
        content: '<p>Earlier context</p><p></p>',
    });
    return editor;
}

function makeTimedEditor() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return makeEditor();
}

describe('AutocompleteExtension decorations', () => {
    it.each([
        { cloud: false, model: 'google/gemini-2.5-flash:nitro' },
        { cloud: true, model: '@openai/gpt-4.1-mini' },
    ])('sends the exact saved Fast Model when cloud=$cloud', async ({ cloud, model }) => {
        testRuntimeConfig.value.public.ssrAuthEnabled = cloud;
        session.signedIn = cloud;
        globalState.value.openrouterKey = cloud ? null : 'synthetic-key';
        AutocompleteState.value.isEnabled = true;
        const workspace = `autocomplete-fast-model-${crypto.randomUUID()}`;
        setActiveWorkspaceDb(workspace);
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const db = getDb();
        const real = await vi.importActual<typeof import('~/utils/chat/openrouterStream')>('~/utils/chat/openrouterStream');
        openRouterStream.mockImplementation(real.openRouterStream);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (url === '/api/openrouter/title-model' && cloud) {
                return Response.json({ model });
            }
            if (url !== '/api/openrouter/stream') throw new Error(`Unexpected request: ${url}`);
            expect(JSON.parse(init?.body as string).model).toBe(model);
            const content = '<next_line> from the fast model</next_line>';
            const frames = cloud
                ? [{ type: 'response.output_text.delta', delta: content }, { type: 'response.completed', response: { output: [] } }]
                : [{ choices: [{ delta: { content } }] }, '[DONE]'];
            return new Response(frames.map(frame => 'data: ' + (typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n\n').join(''),
                { headers: { 'Content-Type': 'text/event-stream' } });
        });
        forgetFastModel();
        try {
            await setKvByName('ai_settings', JSON.stringify({ titleGenerationModel: cloud ? 'local/stale-fast-model' : model }), db);
            await setKvByName(DOCUMENT_AI_SETTINGS_KEY, JSON.stringify({ modelId: 'openai/document-edit-model' }), db);
            const current = makeEditor();
            current.commands.setTextSelection(current.state.doc.content.size - 1);
            current.view.focus();
            current.commands.insertContent('A');
            await vi.waitFor(() => expect(current.view.dom.querySelector('.autocomplete-suggestion')?.textContent)
                .toContain('from the fast model'));
            expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(cloud
                ? ['/api/openrouter/title-model', '/api/openrouter/stream']
                : ['/api/openrouter/stream']);
        } finally {
            forgetFastModel();
            setActiveWorkspaceDb(null);
            evictWorkspaceDb(workspace);
            await Dexie.delete(db.name);
            setHookEngine(null);
        }
    });

    it.each(['already offline', 'brief disconnect during debounce'] as const)('pauses autocomplete for %s and resumes only on new online typing', async phase => {
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        globalState.value.openrouterKey = 'synthetic-key';
        AutocompleteState.value.isEnabled = true;
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(phase !== 'already offline');
        openRouterStream.mockImplementation(async function* () {
            yield { type: 'text', text: '<next_line> continuation</next_line>' };
        });
        const current = makeTimedEditor();
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        current.view.focus();
        current.commands.insertContent('A');
        if (phase === 'brief disconnect during debounce') {
            online.mockReturnValue(false);
            window.dispatchEvent(new Event('offline'));
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
        }
        await vi.advanceTimersByTimeAsync(750);
        expect(openRouterStream).not.toHaveBeenCalled();
        online.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        current.commands.insertContent('B');
        await vi.advanceTimersByTimeAsync(600);
        await vi.waitFor(() => expect(openRouterStream).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(current.view.dom.querySelector('.autocomplete-suggestion')?.textContent).toContain('continuation'));
    });

    it.each(['completion', 'error'] as const)('aborts on disconnect and ignores a late %s after reconnect', async result => {
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        globalState.value.openrouterKey = 'synthetic-key';
        AutocompleteState.value.isEnabled = true;
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        let finish!: () => void;
        let completed = false;
        const gate = new Promise<void>(resolve => { finish = resolve; });
        openRouterStream.mockImplementationOnce(async function* () {
            try {
                await gate;
                if (result === 'error') throw new TypeError('Failed to fetch');
                yield { type: 'text', text: '<next_line> obsolete</next_line>' };
            } finally { completed = true; }
        }).mockImplementationOnce(async function* () {
            yield { type: 'text', text: '<next_line> reconnected</next_line>' };
        });
        const current = makeTimedEditor();
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        current.view.focus();
        current.commands.insertContent('A');
        await vi.advanceTimersByTimeAsync(600);
        try {
            await vi.waitFor(() => expect(openRouterStream).toHaveBeenCalledOnce());
            const signal: AbortSignal = openRouterStream.mock.calls[0]![0].signal;
            online.mockReturnValue(false);
            window.dispatchEvent(new Event('offline'));
            expect(signal.aborted).toBe(true);
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            finish();
            await vi.waitFor(() => expect(completed).toBe(true));
            await vi.advanceTimersByTimeAsync(0);
            expect(current.view.dom.querySelector('.autocomplete-suggestion')).toBeNull();
            expect(errors).not.toHaveBeenCalled();
            current.commands.insertContent('B');
            await vi.advanceTimersByTimeAsync(600);
            await vi.waitFor(() => expect(current.view.dom.querySelector('.autocomplete-suggestion')?.textContent).toContain('reconnected'));
        } finally { finish(); }
    });

    it.each([
        { name: 'signed in without any key', signedIn: true, instanceKey: false, userKey: null, requiresUserKey: false, calls: 0 },
        { name: 'guest with only an instance key', signedIn: false, instanceKey: true, userKey: null, requiresUserKey: false, calls: 0 },
        { name: 'required user key missing', signedIn: true, instanceKey: true, userKey: null, requiresUserKey: true, calls: 0 },
        { name: 'signed in with an instance key', signedIn: true, instanceKey: true, userKey: null, requiresUserKey: false, calls: 1 },
        { name: 'Cloud account connected', signedIn: true, instanceKey: false, userKey: null, requiresUserKey: true, connected: true, calls: 1 },
        { name: 'user key available', signedIn: false, instanceKey: false, userKey: 'synthetic-key', requiresUserKey: false, calls: 1 },
    ])('requests suggestions only with usable credentials: $name', async ({ signedIn, instanceKey, userKey, requiresUserKey, calls, connected }) => {
        session.signedIn = signedIn; session.connected = connected === true;
        testRuntimeConfig.value.public.ssrAuthEnabled = userKey === null;
        testRuntimeConfig.value.public.openRouter.hasInstanceKey = instanceKey;
        testRuntimeConfig.value.public.openRouter.requireUserKey = requiresUserKey;
        globalState.value.openrouterKey = userKey;
        AutocompleteState.value.isEnabled = true;
        openRouterStream.mockImplementation(async function* () {
            yield { type: 'text', text: '<next_line> continuation</next_line>' };
        });
        const current = makeTimedEditor();
        // Wait for the real model lookup, even when credentials prevent streaming.
        const suggestions: (string | null)[] = [];
        current.on('transaction', ({ transaction }) => {
            const result = transaction.getMeta('suggestionSet');
            if (result !== undefined) suggestions.push(result);
        });
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        current.view.focus();
        current.commands.insertContent('A');
        await vi.advanceTimersByTimeAsync(750);
        await vi.waitFor(() => expect(suggestions).toHaveLength(1), { interval: 0 });
        expect(openRouterStream).toHaveBeenCalledTimes(calls);
        if (calls) expect(current.view.dom.querySelector('.autocomplete-suggestion')).not.toBeNull();
    });

    it('does not request suggestions when saved or synced content is restored into a focused editor', async () => {
        globalState.value.openrouterKey = 'synthetic-key';
        AutocompleteState.value.isEnabled = true;
        openRouterStream.mockImplementation(async function* () {});
        const current = makeTimedEditor();
        current.view.focus();
        current.commands.setContent('<p>Restored content</p>', { emitUpdate: false });
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        await vi.advanceTimersByTimeAsync(750);
        expect(openRouterStream).not.toHaveBeenCalled();
    });

    it('replaces the empty-node placeholder with one caret-anchored suggestion', () => {
        const current = makeEditor();
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        (current.commands as unknown as { setSuggestion: (value: string) => boolean })
            .setSuggestion('A clean continuation');

        const activeNode = current.view.dom.querySelector('.has-autocomplete-suggestion');
        const suggestion = current.view.dom.querySelector('.autocomplete-suggestion');
        expect(activeNode?.classList.contains('is-empty')).toBe(true);
        expect(suggestion?.querySelector('.autocomplete-suggestion__text')?.textContent)
            .toBe('A clean continuation');
        expect(suggestion?.querySelector('.autocomplete-suggestion__hint')?.textContent)
            .toBe('Tab');
        expect(current.view.dom.querySelectorAll('.autocomplete-suggestion')).toHaveLength(1);
    });

    it('does not render autocomplete in the middle of a text block', () => {
        const current = makeEditor();
        current.commands.setTextSelection(4);
        (current.commands as unknown as { setSuggestion: (value: string) => boolean })
            .setSuggestion('should stay hidden');

        expect(current.view.dom.querySelector('.autocomplete-suggestion')).toBeNull();
        expect(current.view.dom.querySelector('.has-autocomplete-suggestion')).toBeNull();
    });

    describe('with a visible suggestion', () => {
        const ghost = (current: Editor) => current.view.dom.querySelector('.autocomplete-suggestion__text')?.textContent;
        const press = (current: Editor, key: string) => current.view.dom.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        function suggest(suggestion: string) {
            const current = makeEditor();
            current.commands.setContent('<p>We say</p><p>Next block</p>');
            current.commands.setTextSelection(7);
            (current.commands as unknown as { setSuggestion: (value: string) => boolean }).setSuggestion(suggestion);
            expect(ghost(current)).toBe(suggestion);
            return current;
        }

        // The last inserted letter equals the first one, which used to count as
        // typing along: the rest stayed suggested and was inserted a second time.
        it.each(['yesterday', ' that '])('accepts %j exactly once', suggestion => {
            const current = suggest(suggestion);
            press(current, 'Tab');
            expect(current.state.doc.firstChild!.textContent).toBe('We say' + suggestion);
            expect(ghost(current)).toBeUndefined();
        });

        it('accepts through the command with the same spacing rules', () => {
            const current = suggest(' that');
            current.commands.insertContent(' ');
            (current.commands as unknown as { setSuggestion: (value: string) => boolean }).setSuggestion(' that');
            (current.commands as unknown as { acceptSuggestion: () => boolean }).acceptSuggestion();
            expect(current.state.doc.firstChild!.textContent).toBe('We say that');
            expect(ghost(current)).toBeUndefined();
        });

        it.each(['Escape', 'ArrowRight', 'Backspace'])('clears on %s even when it starts with the last typed letter', key => {
            const current = suggest('yesterday');
            press(current, key);
            expect(ghost(current)).toBeUndefined();
        });

        it('consumes matching text as it is typed and clears on a mismatch', () => {
            const current = suggest(' that');
            current.view.dispatch(current.state.tr.insertText(' '));
            expect(ghost(current)).toBe('that');
            current.view.dispatch(current.state.tr.insertText('Th'));
            expect(ghost(current)).toBe('at');
            current.view.dispatch(current.state.tr.insertText('x'));
            expect(ghost(current)).toBeUndefined();
        });

        it('survives metadata-only updates and edits elsewhere, but not a moved caret', () => {
            const current = suggest('yesterday');
            current.view.dispatch(current.state.tr.setMeta('scope-refresh', true));
            expect(ghost(current)).toBe('yesterday');
            current.view.dispatch(current.state.tr.insertText('!', current.state.doc.content.size - 1));
            expect(ghost(current)).toBe('yesterday');
            current.commands.setTextSelection(current.state.doc.content.size - 1);
            expect(ghost(current)).toBeUndefined();
        });
    });

    it('suggests for the latest text when typing continues during a request', async () => {
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        globalState.value.openrouterKey = 'synthetic-key';
        AutocompleteState.value.isEnabled = true;
        openRouterStream.mockImplementationOnce(async function* () { await new Promise(() => {}); })
            .mockImplementationOnce(async function* () { yield { type: 'text', text: '<next_line> latest</next_line>' }; });
        const current = makeTimedEditor();
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        current.view.focus();
        current.commands.insertContent('A');
        await vi.advanceTimersByTimeAsync(600);
        await vi.waitFor(() => expect(openRouterStream).toHaveBeenCalledOnce());
        const signal = openRouterStream.mock.calls[0]![0].signal as AbortSignal;
        current.commands.insertContent('B');
        expect(signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(600);
        await vi.waitFor(() => expect(current.view.dom.querySelector('.autocomplete-suggestion')?.textContent).toContain('latest'), { timeout: 2000 });
    });

    it('does not resurrect a legacy localStorage key after logout', async () => {
        AutocompleteState.value.isEnabled = true;
        globalState.value.openrouterKey = null;
        localStorage.setItem('openrouter_api_key', 'legacy-key');

        const current = makeTimedEditor();
        current.commands.setTextSelection(current.state.doc.content.size - 1);
        current.commands.insertContent('A');

        await vi.advanceTimersByTimeAsync(700);
        expect(openRouterStream).not.toHaveBeenCalled();
    });
});

it('times out a hung autocomplete and allows the next edit to request a suggestion', async () => {
    testRuntimeConfig.value.public.ssrAuthEnabled = false;
    globalState.value.openrouterKey = 'synthetic-key';
    AutocompleteState.value.isEnabled = true;
    openRouterStream.mockImplementationOnce(async function* () { await new Promise(() => {}); })
        .mockImplementationOnce(async function* () { yield { type: 'text', text: '<next_line> recovered</next_line>' }; });
    const current = makeTimedEditor();
    current.view.focus();
    current.commands.setTextSelection(current.state.doc.content.size - 1);
    current.commands.insertContent('A');
    await vi.advanceTimersByTimeAsync(599);
    expect(openRouterStream).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Let IndexedDB finish without advancing the request timeout.
    await vi.waitFor(() => expect(openRouterStream).toHaveBeenCalledTimes(1), { interval: 0 });
    const signal = openRouterStream.mock.calls[0]![0].signal;
    await vi.advanceTimersByTimeAsync(4999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    current.commands.insertContent('B');
    await vi.advanceTimersByTimeAsync(750);
    await vi.waitFor(() => expect(current.view.dom.querySelector('.autocomplete-suggestion')?.textContent).toContain('recovered'));
    expect(openRouterStream).toHaveBeenCalledTimes(2);
});
