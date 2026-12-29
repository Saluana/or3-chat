import { computed, defineComponent, h, inject, onBeforeUnmount, onMounted, provide, ref, watch, type VNode } from 'vue';
import {
    CODE_BLOCK_META_KEY, GLOBAL_CODE_BLOCK_ACTIONS, CodeBlock,
    createStreamingHighlighter, loadRegisteredShikiLanguage, useShikiHighlighter,
} from 'streamdown-vue';
import UIcon from '@nuxt/ui/components/Icon.vue';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useIcon } from '~/composables/useIcon';
import {
    appendPlainCode, CODE_COPIED_MS, codeActionsClass, codeBlockClass, codeBodyClass, codeButtonClass,
    codeHeaderClass, codeLanguageClass, copyCodeToClipboard, downloadCodeFile, installDualThemeStyles,
    plainCodeHtml, replaceCodeHtml,
} from './code-html';
import {
    cacheHighlightHtml, fenceCode, formatHighlightHtml, getCachedHighlightHtml, highlightThemeKey,
    highlightColorScheme, highlightWorkerPool, resolveHighlightTheme, type HighlightInput,
} from './highlight-worker-pool';

const HIGHLIGHT_INTERVAL_MS = 100;
const STREAM_QUIET_MS = 120;

export const WorkerCodeBlock = defineComponent({
    name: 'WorkerCodeBlock',
    extends: CodeBlock,
    inheritAttrs: false,
    setup(props, { attrs, slots }) {
        const active = useCachedViewActivity();
        const globalActions = inject(GLOBAL_CODE_BLOCK_ACTIONS, []);
        const code = computed(() => fenceCode(props.code));
        const copyIcon = useIcon('ui.copy');
        const copiedIcon = useIcon('ui.check');
        const downloadIcon = useIcon('ui.download');
        const copied = ref(false);
        let copiedTimer: ReturnType<typeof setTimeout> | undefined;
        provide(CODE_BLOCK_META_KEY, {
            get code() { return code.value; },
            get language() { return props.language; },
        });

        function snapshot(): HighlightInput {
            const theme = resolveHighlightTheme(props.theme);
            return {
                code: code.value,
                language: props.language || 'txt',
                theme: typeof theme === 'string' ? theme : { light: theme.light, dark: theme.dark },
            };
        }
        const options = () => ({ showLineNumbers: props.showLineNumbers, selectable: props.selectable });
        const isStreaming = () => attrs['data-streaming'] === 'true' || attrs['data-streaming'] === true;
        const cached = (input: HighlightInput) => props.highlight ? undefined : getCachedHighlightHtml(input, options());

        const initial = snapshot();
        const initialHighlight = typeof window === 'undefined' ? undefined : cached(initial);
        const initialHtml = initialHighlight ?? plainCodeHtml(initial.code, props.language, props.showLineNumbers, props.selectable);
        let body: HTMLElement | null = null;
        let renderedCode = initial.code;
        let highlightedCode = initialHighlight === undefined ? undefined : initial.code;
        let unsavedHighlight: string | undefined;
        let fallback: ReturnType<typeof createStreamingHighlighter> | undefined;
        let lease: ReturnType<typeof highlightWorkerPool.acquire> | undefined;
        let mounted = false;
        let version = 0;
        let sequence = 0;
        let applied = 0;
        let requested: string | undefined;
        let lastRequest = -Infinity;
        let throttled: ReturnType<typeof setTimeout> | undefined;
        let quiet: ReturnType<typeof setTimeout> | undefined;
        let streaming = isStreaming();
        let media: MediaQueryList | undefined;

        async function copyCode() {
            if (!await copyCodeToClipboard(code.value) || !mounted) return;
            copied.value = true;
            clearTimeout(copiedTimer);
            copiedTimer = setTimeout(() => { copied.value = false; }, CODE_COPIED_MS);
        }

        function renderPlain(input: HighlightInput) {
            if (body) replaceCodeHtml(body, plainCodeHtml(input.code, props.language, props.showLineNumbers, props.selectable));
            renderedCode = input.code;
            highlightedCode = undefined;
            unsavedHighlight = undefined;
        }

        function clearSettledState() {
            // A quiet interval can still be inside an open streaming fence.
            if (streaming || isStreaming()) return;
            lease?.clearState();
            fallback = undefined;
        }

        function applyHighlight(input: HighlightInput, html: string, current: HighlightInput) {
            if (!body) return;
            replaceCodeHtml(body, html);
            highlightedCode = input.code;
            unsavedHighlight = undefined;
            renderedCode = current.code;
            if (current.code === input.code) clearSettledState();
            else if (!appendPlainCode(body, input.code, current.code, props.showLineNumbers)) renderPlain(current);
        }

        async function highlightLocally(input: HighlightInput) {
            const highlighter = await useShikiHighlighter();
            if (!highlighter.getLoadedLanguages().includes(input.language)) await loadRegisteredShikiLanguage(input.language);
            fallback ??= createStreamingHighlighter(highlighter);
            return fallback(input);
        }

        function requestHighlight() {
            clearTimeout(throttled);
            throttled = undefined;
            if (!mounted || !active.value) return;
            const input = snapshot();
            if (!input.code) return;
            if (highlightedCode === input.code) {
                clearSettledState();
                if (!streaming && unsavedHighlight !== undefined) {
                    cacheHighlightHtml(input, options(), unsavedHighlight);
                    unsavedHighlight = undefined;
                }
                return;
            }
            if (requested === input.code) return;
            const html = cached(input);
            if (html !== undefined) {
                applyHighlight(input, html, input);
                return;
            }
            const requestVersion = version;
            const requestId = ++sequence;
            const settings = options();
            lastRequest = Date.now();
            requested = input.code;
            const highlight = props.highlight ?? (typeof Worker === 'undefined'
                ? highlightLocally : (lease ??= highlightWorkerPool.acquire()).highlight);
            void (async () => {
                try {
                    const raw = await highlight(input);
                    if (requestVersion !== version || requestId <= applied) return;
                    const current = snapshot();
                    if (!current.code.startsWith(input.code)) return;
                    const formatted = formatHighlightHtml(raw, settings);
                    applied = requestId;
                    applyHighlight(input, formatted, current);
                    if (input.code === current.code && !props.highlight) {
                        if (streaming) unsavedHighlight = formatted;
                        else cacheHighlightHtml(input, settings, formatted);
                    }
                } catch {
                    // Literal code remains visible when a request fails or is superseded.
                } finally {
                    if (requestVersion === version && requestId === sequence) requested = undefined;
                }
            })();
        }

        function clearTimers() {
            clearTimeout(throttled);
            throttled = undefined;
            clearTimeout(quiet);
        }

        function scheduleHighlight() {
            streaming = true;
            if (throttled === undefined) {
                throttled = setTimeout(requestHighlight, Math.max(0, HIGHLIGHT_INTERVAL_MS - (Date.now() - lastRequest)));
            }
            clearTimeout(quiet);
            quiet = setTimeout(() => {
                streaming = false;
                requestHighlight();
            }, STREAM_QUIET_MS);
        }

        function invalidateRequests() {
            version++;
            requested = undefined;
            lastRequest = -Infinity;
            clearTimers();
        }

        watch(() => [
            props.code, props.language, highlightThemeKey(resolveHighlightTheme(props.theme)),
            props.highlight, props.showLineNumbers, props.selectable, isStreaming(),
        ] as const, (next, previous) => {
            const input = snapshot();
            const optionsChanged = next.slice(1, -1).some((value, index) => value !== previous[index + 1]);
            const appended = input.code !== renderedCode && input.code.startsWith(renderedCode);
            if (optionsChanged || (!appended && input.code !== renderedCode)) {
                invalidateRequests();
                const html = cached(input);
                if (html === undefined) renderPlain(input);
                else applyHighlight(input, html, input);
            } else if (appended) {
                if (!body || !appendPlainCode(body, renderedCode, input.code, props.showLineNumbers)) renderPlain(input);
                renderedCode = input.code;
            }

            if (!mounted || !active.value) return;
            if (previous[6] && !next[6]) {
                streaming = false;
                clearTimers();
                requestHighlight();
            } else if (next[6] || (appended && !optionsChanged)) {
                scheduleHighlight();
            } else {
                streaming = false;
                clearTimers();
                requestHighlight();
            }
        }, { flush: 'post' });

        function onSchemeChange() {
            if (props.theme) return;
            invalidateRequests();
            const input = snapshot();
            const html = cached(input);
            if (html === undefined) {
                renderPlain(input);
                requestHighlight();
            } else applyHighlight(input, html, input);
        }

        function activate() {
            streaming = isStreaming();
            if (streaming) scheduleHighlight();
            else requestHighlight();
        }

        function deactivate() {
            invalidateRequests();
            lease?.release();
            lease = undefined;
            fallback = undefined;
        }

        onMounted(() => {
            mounted = true;
            installDualThemeStyles(document);
            media = highlightColorScheme();
            media?.addEventListener('change', onSchemeChange);
            if (active.value) activate();
        });
        watch(active, visible => {
            if (!mounted) return;
            if (visible) activate();
            else deactivate();
        }, { flush: 'sync' });
        onBeforeUnmount(() => {
            mounted = false;
            clearTimeout(copiedTimer);
            deactivate();
            media?.removeEventListener('change', onSchemeChange);
        });

        return (): VNode => h('div', {
            class: codeBlockClass,
            'data-streamdown': 'code-block',
            ...attrs,
        }, [
            h('div', {
                class: codeHeaderClass,
                'data-streamdown': 'code-block-header',
            }, [
                props.language ? h('span', {
                    class: codeLanguageClass,
                    'data-streamdown': 'code-lang',
                }, props.language) : h('span', { class: 'h-4', 'data-streamdown': 'code-lang-empty' }),
                h('div', { class: codeActionsClass, 'data-streamdown': 'code-actions' }, [
                    ...props.actions.map((action, key) => h(action, { key, code: code.value, language: props.language })),
                    ...globalActions.map((action, index) => h(action, { key: `g-${index}`, code: code.value, language: props.language })),
                    ...(slots.actions?.() ?? []),
                    props.hideDownload ? null : h('button', {
                        type: 'button', class: codeButtonClass, 'data-streamdown': 'download-button',
                        'aria-live': 'polite', title: 'Download code', onClick: () => downloadCodeFile(code.value, props.language),
                    }, [
                        h(UIcon, { name: downloadIcon.value, class: 'h-4 w-4', 'aria-hidden': 'true' }),
                        h('span', { class: 'sr-only' }, 'Download'),
                    ]),
                    props.hideCopy ? null : h('button', {
                        type: 'button', class: codeButtonClass, 'data-streamdown': 'copy-button',
                        'aria-live': 'polite', onClick: copyCode,
                    }, [
                        h(UIcon, { name: copied.value ? copiedIcon.value : copyIcon.value, class: 'h-4 w-4', 'aria-hidden': 'true' }),
                        h('span', { class: 'sr-only' }, copied.value ? 'Copied' : 'Copy'),
                    ]),
                ]),
            ]),
            h('div', {
                ref: (element: unknown) => { body = element as HTMLElement | null; },
                innerHTML: initialHtml,
                class: codeBodyClass,
                'data-streamdown': 'code-body',
            }),
        ]);
    },
});
