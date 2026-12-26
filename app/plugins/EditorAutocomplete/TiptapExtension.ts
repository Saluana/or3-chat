import { policyNumber } from '../../../shared/config/operator-policy';
import { Extension, Editor } from '@tiptap/core';
import { Plugin, PluginKey, EditorState, Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, EditorView } from '@tiptap/pm/view';
import { useDebounceFn } from '@vueuse/core';
import { isMobile } from '~/state/global';
import { openRouterStream } from '~/utils/chat/openrouterStream';
import AutocompleteState from './state';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { normalizeAutocompleteSuggestion } from './suggestion-utils';
import { useRuntimeConfig } from '#imports';
import { useUserApiKey } from '~/core/auth/useUserApiKey';
import { resolveOpenRouterKeyAvailability } from '~/core/auth/openRouterKeyAvailability';
import { readLocalOpenAiKey } from '~/core/auth/useOpenAiKey';
import { getDb } from '~/db/client';
import { resolveFastModel } from '~/utils/fast-model';
import { isOpenAiModel } from '~~/shared/openai/models';

function ensureFocus(view: EditorView) {
    if (view.isDestroyed || !view.dom.isConnected) return;
    const pane = view.dom.closest('.workspace-pane');
    const owner = pane?.id;
    const active = document.activeElement;
    if (active && active !== document.body && !view.dom.contains(active)) return;
    requestAnimationFrame(() => {
        if (view.isDestroyed || !view.dom.isConnected || view.dom.closest('[inert], [aria-hidden="true"], .workspace-pane-cached-hidden')) return;
        if (view.dom.closest('.workspace-pane') !== pane || pane?.id !== owner) return;
        if (pane && pane.parentElement?.querySelector('.pane-active') && !pane.matches('.pane-active')) return;
        const next = document.activeElement;
        if (next === view.dom || (next !== document.body && next !== active)) return;
        if (next === document.body && document.querySelector('[role="dialog"][data-state="open"]')) return;
        view.focus();
    });
}

interface AutocompletePluginState {
    suggestion: string;
    loading: boolean;
}

const IDLE_STATE: AutocompletePluginState = { suggestion: '', loading: false };

function isOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isAbortLikeError(error: unknown): boolean {
    if (error instanceof DOMException) return error.name === 'AbortError';
    return error instanceof Error && error.name === 'AbortError';
}

function isMissingKeyError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    if ((error as { code?: unknown }).code === 'ERR_AUTH') return true;
    const message = error.message.toLowerCase();
    return (
        message.includes('missing openrouter api key') ||
        message.includes('user openrouter api key required') ||
        message.includes('openrouter api key not found')
    );
}

async function editorAutoComplete(content: string, abortSignal?: AbortSignal) {
    if (isOffline()) return { completion: '' };
    const config = useRuntimeConfig();
    const cloud = config.public.ssrAuthEnabled === true;
    // Autocomplete shares the workspace fast model with titles and project memory.
    const model = await resolveFastModel(getDb());
    abortSignal?.throwIfAborted();
    const { apiKey, connected } = useUserApiKey();
    const orKey = cloud ? null : apiKey.value;
    const availability = resolveOpenRouterKeyAvailability(config.public.openRouter);
    const accountKey = cloud && availability.allowUserOverride && connected.value;
    // The server resolves Cloud OpenAI keys; a local install needs this device's key.
    const ready = isOpenAiModel(model) ? cloud || Boolean(await readLocalOpenAiKey())
        : accountKey || availability.hasUsableKey(orKey);
    if (!ready || (cloud && !getCachedSessionContext()?.user?.id)) return { completion: '' };

    const { default: systemPrompt } = await import('./AutocompletePrompt');
    abortSignal?.throwIfAborted();
    if (isOffline()) return { completion: '' };
    const prompt = systemPrompt(content);

    let generatedText = '';

    try {
        for await (const event of openRouterStream({
            apiKey: orKey,
            model,
            orMessages: [
                {
                    role: 'system',
                    content: prompt,
                },
                {
                    role: 'user',
                    content,
                },
            ],
            modalities: ['text'],
            // A suggestion is only useful while the writer is still at the cursor.
            reasoning: { effort: 'none' },
            signal: abortSignal,
        })) {
            if (event.type === 'text') {
                generatedText += event.text;
            }
        }
    } catch (error) {
        if (isAbortLikeError(error)) {
            throw error;
        }
        // In local/dev builds without any OpenRouter key configured, autocomplete
        // should fail soft instead of throwing on every keystroke.
        if (isMissingKeyError(error)) {
            return { completion: '' };
        }
        throw new Error(
            error instanceof Error ? error.message : 'Autocomplete request failed'
        );
    }

    let parsedCompletion = '';

    // Try to match with closing tag first
    let match = /<next_line>(.*?)<\/next_line>/s.exec(generatedText);

    // If no closing tag, try to match just the opening tag and take everything after it
    if (!match) {
        match = /<next_line>(.+)/s.exec(generatedText);
    }

    if (match && match[1]) {
        // Don't trim! The AI handles spacing based on the prompt instructions
        parsedCompletion = match[1];
    }

    if (!parsedCompletion || parsedCompletion.length === 0) {
        return { completion: '' };
    }

    return { completion: parsedCompletion };
}

const pluginKey = new PluginKey<AutocompletePluginState>('autocomplete');

function getContextWithCursor(state: EditorState): string {
    const { selection, doc } = state;

    if (doc.content.size === 0 || !selection.$anchor) {
        return '<cursor-position />';
    }

    const MAX_CHARS = 1000;
    const start = Math.max(0, selection.from - MAX_CHARS);
    const end = Math.min(doc.content.size, selection.from + MAX_CHARS);

    const before = doc.textBetween(start, selection.from, '\n');
    const after = doc.textBetween(selection.from, end, '\n');

    return `${before}<cursor-position />${after}`;
}

function getTextBeforeCursor(state: EditorState, maxChars = 240): string {
    const start = Math.max(0, state.selection.from - maxChars);
    return state.doc.textBetween(start, state.selection.from, '\n');
}

function canShowAutocomplete(state: EditorState): boolean {
    const { selection } = state;
    return selection.empty &&
        selection.$from.parent.isTextblock &&
        selection.$from.parentOffset === selection.$from.parent.content.size;
}

function hasSuggestion(state: EditorState): boolean {
    const plugin = pluginKey.getState(state);
    return !!(plugin?.suggestion || plugin?.loading);
}

function clearSuggestion(editor: Editor): boolean {
    if (!hasSuggestion(editor.state)) return false;
    editor.view.dispatch(editor.state.tr.setMeta('suggestionCleared', true));
    return true;
}

/** Insert the visible suggestion at the caret. False when there is nothing to accept. */
function insertSuggestion(tr: Transaction, state: EditorState): boolean {
    const plugin = pluginKey.getState(state);
    if (!plugin?.suggestion || plugin.loading || !canShowAutocomplete(state)) return false;
    const { from, $from } = state.selection;
    const spaced = $from.parentOffset === 0 || state.doc.textBetween(from - 1, from, '') === ' ';
    const text = spaced && plugin.suggestion.startsWith(' ')
        ? plugin.suggestion.trimStart() : plugin.suggestion;
    tr.insertText(text, from).setMeta('suggestionAccepted', true);
    return true;
}

/** Text the transaction typed at the caret, or null for any other change. */
function typedText(oldState: EditorState, newState: EditorState): string | null {
    const from = oldState.selection.from;
    const length = newState.selection.from - from;
    if (!oldState.selection.empty || !newState.selection.empty || length <= 0
        || newState.doc.content.size - oldState.doc.content.size !== length) return null;
    const text = newState.doc.textBetween(from, from + length, '');
    return text.length === length ? text : null;
}

export const AutocompleteExtension = Extension.create<{}>({
    name: 'autocomplete',

    addProseMirrorPlugins() {
        let editorView: EditorView | null = null;
        let abortController: AbortController | null = null;
        // Unique requestId for each fetch to guard against race conditions
        let requestId = 0;
        // Store the context and selection used for the latest fetch
        let lastFetchContext: string | null = null;
        let lastFetchSelection: { from: number; to: number } | null = null;
        // Loading timeout to prevent stuck loading state
        let loadingTimeoutId: number | null = null;

        // Helper function to abort current request and cancel debounce
        function abortCurrentRequest() {
            requestId++;
            if (loadingTimeoutId !== null) clearTimeout(loadingTimeoutId);
            loadingTimeoutId = null;
            if (abortController) {
                abortController.abort();
                abortController = null;
            }
        }

        // Helper function to dispatch state updates in batch
        function dispatchStateUpdate(
            view: EditorView,
            updates: Record<string, any>
        ) {
            if (!view || view.isDestroyed) return;

            const tr = view.state.tr;
            Object.entries(updates).forEach(([key, value]) => {
                tr.setMeta(key, value);
            });
            view.dispatch(tr);
        }

        // Start loading timeout to prevent stuck loading states
        function startLoadingTimeout() {
            // Clear any existing timeout first
            if (loadingTimeoutId !== null) {
                clearTimeout(loadingTimeoutId);
            }

            // Set new timeout
            loadingTimeoutId = window.setTimeout(() => {
                if (editorView && !editorView.isDestroyed) {
                    const state = pluginKey.getState(editorView.state);
                    if (state?.loading) {
                        abortCurrentRequest();
                        dispatchStateUpdate(editorView, { loading: false, suggestionCleared: true });
                    }
                }
                loadingTimeoutId = null;
            }, policyNumber('documents.autocomplete.timeoutMs', 5000)); // 5 second timeout
        }

        // Use standard debounce for initial setup
        const debouncedFetchAndDispatch = useDebounceFn(async (typedDocument: EditorState['doc'], queuedRequestId: number) => {
            // Check if autocomplete is enabled
            if (!AutocompleteState.value.isEnabled || isOffline() || queuedRequestId !== requestId) {
                return;
            }

            if (!editorView || editorView.isDestroyed || !editorView.hasFocus() || !editorView.editable
                || editorView.state.doc !== typedDocument) {
                return;
            }

            const latestState = pluginKey.getState(editorView.state);

            if (!canShowAutocomplete(editorView.state)) {
                if (latestState?.suggestion || latestState?.loading) {
                    dispatchStateUpdate(editorView, {
                        suggestionCleared: true,
                        loading: false,
                    });
                }
                return;
            }

            // IMPORTANT: Skip if already loading to prevent concurrent fetches
            if (latestState?.loading) {
                return;
            }

            const viewAtStart = editorView;
            if (!viewAtStart || viewAtStart.isDestroyed) {
                return;
            }

            // Capture context and selection snapshot before fetch
            const contextWithCursor = getContextWithCursor(viewAtStart.state);
            const selection = viewAtStart.state.selection;
            lastFetchContext = contextWithCursor;
            lastFetchSelection = { from: selection.from, to: selection.to };

            // Use the helper function to abort current request
            abortCurrentRequest();

            abortController = new AbortController();
            const signal = abortController.signal;
            // Increment requestId for each fetch
            requestId++;
            const thisRequestId = requestId;

            // Set loading: true in plugin state before starting fetch
            // Only set loading if the view is still valid
            const currentLoadingState = pluginKey.getState(
                viewAtStart.state
            )?.loading;

            if (
                viewAtStart &&
                !viewAtStart.isDestroyed &&
                currentLoadingState === false
            ) {
                dispatchStateUpdate(viewAtStart, { loading: true });
                // Start loading timeout
                startLoadingTimeout();
            }

            // (Moved contextWithCursor logic above)
            let apiSuggestion: string | null = null;
            try {
                const response = await editorAutoComplete(
                    contextWithCursor,
                    signal
                );
                apiSuggestion = response?.completion ?? null;
            } catch (error: any) {
                if (isAbortLikeError(error) || signal.aborted || thisRequestId !== requestId || isOffline()) {
                    if (thisRequestId === requestId && !viewAtStart.isDestroyed) {
                        dispatchStateUpdate(viewAtStart, {
                            suggestionCleared: true, loading: false,
                        });
                    }
                    return;
                }
                console.error('API call failed', error);
                apiSuggestion = null;
            } finally {
                if (thisRequestId === requestId && loadingTimeoutId !== null) {
                    clearTimeout(loadingTimeoutId);
                    loadingTimeoutId = null;
                }
                // Check view validity AGAIN after await, before any potential dispatch
                if (!viewAtStart || viewAtStart.isDestroyed) {
                    // Reset local abortController if it wasn't used or if it's the one we created
                    if (abortController && abortController.signal === signal) {
                        abortController = null;
                    }
                    return; // Don't dispatch anything if view is gone
                }

                // Reset local abortController only if the fetch completed (not aborted)
                if (
                    abortController &&
                    abortController.signal === signal &&
                    !signal.aborted
                ) {
                    abortController = null;
                }
            }

            // Only dispatch if this is the latest request AND context/selection match
            if (thisRequestId === requestId) {
                const currentContext = getContextWithCursor(viewAtStart.state);
                const currentSelection = viewAtStart.state.selection;
                const contextMatches = currentContext === lastFetchContext;
                const selectionMatches =
                    lastFetchSelection &&
                    currentSelection.from === lastFetchSelection.from &&
                    currentSelection.to === lastFetchSelection.to;

                if (contextMatches && selectionMatches) {
                    if (viewAtStart && !viewAtStart.isDestroyed) {
                        dispatchStateUpdate(viewAtStart, {
                            suggestionSet: apiSuggestion,
                        });
                    }
                } else {
                    // Always clear loading if fetch result is stale
                    if (viewAtStart && !viewAtStart.isDestroyed) {
                        dispatchStateUpdate(viewAtStart, {
                            suggestionCleared: true,
                            loading: false,
                        });
                    }
                }
            }
        }, policyNumber('documents.autocomplete.debounceMs', 600));

        return [
            new Plugin<AutocompletePluginState>({
                key: pluginKey,
                view(view) {
                    editorView = view;

                    // Arrow keys retire a suggestion even when the caret cannot move.
                    // Tab, Escape and Backspace live in addKeyboardShortcuts().
                    const handleKeyDown = (event: KeyboardEvent) => {
                        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
                        if (hasSuggestion(view.state)) dispatchStateUpdate(view, { suggestionCleared: true });
                    };

                    view.dom.addEventListener('keydown', handleKeyDown);

                    function handleBlur() {
                        // Use helper to abort current request
                        abortCurrentRequest();
                        // On blur, clear suggestions and loading state
                        const pluginState = pluginKey.getState(view.state);
                        if (
                            (pluginState?.suggestion &&
                                pluginState.suggestion.length > 0) ||
                            pluginState?.loading
                        ) {
                            dispatchStateUpdate(view, {
                                suggestionCleared: true,
                                loading: false,
                            });
                        }
                    }
                    function handleOffline() {
                        // Retire queued work as well as the active stream. A quick
                        // reconnect must not replay a pre-disconnect debounce.
                        abortCurrentRequest();
                        dispatchStateUpdate(view, { suggestionCleared: true, loading: false });
                    }
                    view.dom.addEventListener('blur', handleBlur);
                    window.addEventListener('offline', handleOffline);

                    return {
                        update(view, prevState) {
                            if (editorView !== view) {
                                editorView = view;
                            }
                        },
                        destroy() {
                            // Clear any loading timeout
                            if (loadingTimeoutId !== null) {
                                clearTimeout(loadingTimeoutId);
                                loadingTimeoutId = null;
                            }

                            // Use helper to abort current request
                            abortCurrentRequest();
                            view.dom.removeEventListener(
                                'keydown',
                                handleKeyDown
                            );
                            view.dom.removeEventListener('blur', handleBlur);
                            window.removeEventListener('offline', handleOffline);
                            editorView = null;
                        },
                    };
                },

                state: {
                    init: () => IDLE_STATE,
                    apply(
                        tr: Transaction,
                        value: AutocompletePluginState,
                        oldState: EditorState,
                        newState: EditorState
                    ): AutocompletePluginState {
                        // Offline work stops. Hydration and incoming sync are
                        // replacements, not typing, so their queued context is stale.
                        if (isOffline() || (tr.docChanged && tr.getMeta('preventUpdate'))) {
                            abortCurrentRequest();
                            return IDLE_STATE;
                        }
                        // An empty paragraph has size 2: nothing to continue.
                        if (tr.doc.content.size <= 2) return IDLE_STATE;

                        const showing = !!(value.suggestion || value.loading);
                        if (showing && !canShowAutocomplete(newState)) {
                            abortCurrentRequest();
                            return IDLE_STATE;
                        }

                        // Explicit outcomes win over anything inferred from the edit.
                        // Accepting inserts text that could otherwise look typed.
                        if (tr.getMeta('suggestionCleared') || tr.getMeta('suggestionAccepted')) {
                            abortCurrentRequest();
                            return IDLE_STATE;
                        }
                        // A failed request reports null and still ends loading.
                        const incoming = tr.getMeta('suggestionSet') as string | null | undefined;
                        if (incoming !== undefined) {
                            return {
                                suggestion: incoming && canShowAutocomplete(newState)
                                    ? normalizeAutocompleteSuggestion(incoming, getTextBeforeCursor(newState))
                                    : '',
                                loading: false,
                            };
                        }

                        if (!tr.docChanged) {
                            // Moving the caret retires the suggestion. Focus, decoration
                            // and other metadata-only updates leave it alone.
                            if (value.suggestion && !newState.selection.eq(oldState.selection)) return IDLE_STATE;
                            const loading = tr.getMeta('loading') as boolean | undefined;
                            return loading === undefined || loading === value.loading ? value : { ...value, loading };
                        }

                        if (value.suggestion) {
                            // An edit elsewhere keeps a suggestion that still fits the caret.
                            const { $from } = newState.selection;
                            if (tr.mapping.map(oldState.selection.from) === $from.pos
                                && $from.parent.textContent === oldState.selection.$from.parent.textContent) return value;
                            // Typing along with the suggestion consumes it.
                            const typed = typedText(oldState, newState);
                            if (typed && value.suggestion.length > typed.length
                                && value.suggestion.toLowerCase().startsWith(typed.toLowerCase())) {
                                return { suggestion: value.suggestion.slice(typed.length), loading: false };
                            }
                        }
                        // The request in flight describes text that no longer exists.
                        if (value.loading) abortCurrentRequest();
                        debouncedFetchAndDispatch(newState.doc, requestId);
                        return IDLE_STATE;
                    },
                },
                props: {
                    decorations(stateEditor: EditorState) {
                        // Check if autocomplete is enabled
                        if (!AutocompleteState.value.isEnabled) {
                            return DecorationSet.empty;
                        }

                        const { suggestion } =
                            pluginKey.getState(stateEditor) || {};
                        const { selection } = stateEditor;

                        if (suggestion && canShowAutocomplete(stateEditor)) {
                            const { from } = selection;

                            // Check if on mobile using the imported isMobile
                            const mobile = isMobile.value;

                            // Create decoration widget
                            const deco = Decoration.widget(
                                from,
                                () => {
                                    const container =
                                        document.createElement('span');
                                    container.contentEditable = 'false';
                                    container.className = 'autocomplete-suggestion';
                                    container.setAttribute('data-autocomplete-suggestion', '');

                                    const suggestionSpan =
                                        document.createElement('span');
                                    suggestionSpan.className = 'autocomplete-suggestion__text';
                                    suggestionSpan.textContent = suggestion;
                                    suggestionSpan.setAttribute('aria-hidden', 'true');
                                    container.appendChild(suggestionSpan);

                                    if (mobile) {
                                        const acceptButton =
                                            document.createElement('button');
                                        acceptButton.className =
                                            'suggestion-accept-btn';
                                        acceptButton.type = 'button';
                                        acceptButton.textContent = 'Accept';
                                        acceptButton.setAttribute(
                                            'aria-label',
                                            'Accept autocomplete suggestion',
                                        );

                                        acceptButton.addEventListener(
                                            'mousedown',
                                            (e) => {
                                                e.preventDefault();
                                                e.stopPropagation();

                                                const view = editorView;
                                                if (!view || view.isDestroyed)
                                                    return;

                                                const tr = view.state.tr;
                                                if (!insertSuggestion(tr, view.state)) return;
                                                view.dispatch(tr);
                                                ensureFocus(view);
                                            }
                                        );

                                        container.appendChild(acceptButton);
                                    } else {
                                        const keyboardHint = document.createElement('span');
                                        keyboardHint.className = 'autocomplete-suggestion__hint';
                                        keyboardHint.textContent = 'Tab';
                                        keyboardHint.setAttribute('aria-hidden', 'true');
                                        container.appendChild(keyboardHint);
                                    }

                                    return container;
                                },
                                {
                                    side: 1,
                                    stopEvent: (event) => {
                                        // Prevent the editor from handling mousedown events on our widget
                                        return event.type === 'mousedown';
                                    },
                                }
                            );

                            const decorations: Decoration[] = [deco];
                            const { $from } = selection;
                            if ($from.depth > 0 && $from.parent.isTextblock) {
                                decorations.unshift(Decoration.node(
                                    $from.before($from.depth),
                                    $from.after($from.depth),
                                    { class: 'has-autocomplete-suggestion' },
                                ));
                            }

                            return DecorationSet.create(stateEditor.doc, decorations);
                        } else {
                            return DecorationSet.empty;
                        }
                    },
                },
            }),
        ];
    },

    addKeyboardShortcuts() {
        return {
            Tab: ({ editor }: { editor: Editor }) => {
                if (!AutocompleteState.value.isEnabled) return false;
                const { state } = editor;
                const { tr } = state;
                if (!insertSuggestion(tr, state)) return false;
                editor.view.dispatch(tr);
                if (!editor.isDestroyed) ensureFocus(editor.view);
                return true;
            },
            Escape: ({ editor }: { editor: Editor }) => {
                if (!AutocompleteState.value.isEnabled) return false;
                return clearSuggestion(editor);
            },
            Backspace: ({ editor }: { editor: Editor }) => {
                // Always false: the deletion itself still has to happen.
                if (AutocompleteState.value.isEnabled) clearSuggestion(editor);
                return false;
            },
        };
    },

    addCommands(): Partial<any> {
        return {
            setSuggestion:
                (suggestion: string) =>
                ({ tr }: { tr: Transaction }) => {
                    tr.setMeta('suggestionSet', suggestion);
                    return true;
                },
            clearSuggestion:
                () =>
                ({ tr, state }: { tr: Transaction; state: EditorState }) => {
                    if (!hasSuggestion(state)) return false;
                    tr.setMeta('suggestionCleared', true);
                    return true;
                },
            acceptSuggestion:
                () =>
                ({ tr, state }: { tr: Transaction; state: EditorState }) => insertSuggestion(tr, state),
        };
    },
});
