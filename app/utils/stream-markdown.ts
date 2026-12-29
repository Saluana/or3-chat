import './stream-markdown-languages';
// Keep required math styles behind the renderer's lazy boundary, but ready
// before it mounts. Idle loading can expose unstyled formulas during a stream.
import 'katex/dist/katex.min.css';
import { tryUseNuxtApp, useNuxtApp } from '#app';
import { useAppConfig } from '#imports';
import { resolveName } from '@nuxt/icon/runtime/components/resolve-name.js';
import type { RuntimeOptions } from '@nuxt/icon/module';
import { WorkerCodeBlock } from './markdown/worker-code-block';
import { cloneVNode, computed, createStaticVNode, defineComponent, h, inject, onBeforeUnmount, shallowRef, watch, type Component, type PropType, type VNode } from 'vue';
import { GLOBAL_CODE_BLOCK_ACTIONS, MermaidBlock, StreamMarkdown as LibraryStreamMarkdown, type ShikiThemeConfig } from 'streamdown-vue';
import { useIcon } from '~/composables/useIcon';
import { prepareLocalMermaid, renderLocalMermaid } from './markdown/local-mermaid.mjs';
import {
    dynamicElementProps, getCompletedMarkdown, getCompletedMarkdownTemplate, needsStreamdownLatex,
    type MarkdownFence, type MarkdownOptions, type MarkdownSegment,
} from './markdown/completed-markdown';
import {
    CODE_COPIED_MS, copyCodeToClipboard, downloadCodeFile, installCodeIconStyle, installDualThemeStyles,
    setCodeCopyState, type CodeIcons,
} from './markdown/code-html';
import { fenceCode, getCachedHighlightHtml, highlightColorScheme, prefetchCodeHighlight, resolveHighlightTheme } from './markdown/highlight-worker-pool';

const referenceDefinition = /^[ \t]*(?:>[ \t]*|[-+*][ \t]+|\d{1,9}[.)][ \t]+)*\[[^\]\n]+\]:/;
const containerLine = /^(?: {4}| {0,3}\t| {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)))/;
const tableSeparator = /^ {0,3}\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*(?:\|[ \t]*)?$/;
const htmlBlock = /^ {0,3}<(?:[!?]|\/?[a-z][a-z\d-]*(?=[\t />]|$))/i;
const codeFence = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const mathFence = /^ {0,3}(\${2,})([^$]*)$/;
const fenceLanguage = /^[\w.+#-]*$/;
const infoSeparator = /[ \t]/;
const fenceIndent = [/^ /gm, /^ {1,2}/gm, /^ {1,3}/gm];
const codeActionSelector = '[data-streamdown="copy-button"][data-or3-code-index], [data-streamdown="download-button"][data-or3-code-index]';

type OpenFence = { start: number; body: number; marker: string; indent: number; language: string };

function createStreamingSplitter() {
    let checkpoint: { prefix: string; boundary: number; blank: boolean; inContainer: boolean; mathFenceLength: number; fence?: OpenFence } | undefined;
    return function splitStreamingMarkdown(content: string) {
        const source = content.includes('\r') ? content.replace(/\r\n?/g, '\n') : content;
        if (checkpoint && !source.startsWith(checkpoint.prefix)) checkpoint = undefined;
        let { boundary = 0, blank = false, inContainer = false, mathFenceLength = 0, fence } = checkpoint ?? {};
        const tailStart = source.lastIndexOf('\n') + 1;
        let end = 0;
        for (let start = checkpoint?.prefix.length ?? 0; start <= source.length; start = end + 1) {
            // Re-read the unfinished line, since more text can change how it parses.
            if (start === tailStart && start !== checkpoint?.prefix.length) {
                checkpoint = { prefix: source.slice(0, start), boundary, blank, inContainer, mathFenceLength, fence };
            }
            if (start === source.length) break;
            end = source.indexOf('\n', start);
            if (end === -1) end = source.length;
            const line = source.slice(start, end);
            const marker = codeFence.exec(line);
            if (fence) {
                if (marker && marker[2]!.startsWith(fence.marker) && !marker[3]!.trim()) {
                    fence = undefined;
                    // A closing fence ends the block even without a blank line.
                    boundary = end;
                }
                continue;
            }
            const math = mathFence.exec(line);
            if (mathFenceLength) {
                if (math && math[1]!.length >= mathFenceLength && !math[2]!.trim()) mathFenceLength = 0;
                continue;
            }
            if (referenceDefinition.test(line)) return;
            if (!line.trim()) {
                blank = true;
                continue;
            }
            // Raw HTML can span blank lines with Markdown-looking content inside.
            if (htmlBlock.test(line)) return;
            const container = containerLine.test(line);
            if (blank && !container && !(inContainer && line.startsWith(' ')) && !tableSeparator.test(line)) {
                boundary = start;
                inContainer = false;
            }
            blank = false;
            inContainer ||= container;

            if (marker && (!inContainer || !marker[1]) && (marker[2]![0] === '~' || !marker[3]!.includes('`'))) {
                const [, indent, delimiter, info] = marker;
                fence = {
                    start, body: end + 1, marker: delimiter!, indent: indent!.length,
                    language: info!.trim().split(infoSeparator, 1)[0]!,
                };
                inContainer = false;
            } else if (math && (!inContainer || line[0] === '$')) {
                mathFenceLength = math[1]!.length;
            }
        }

        if (!fence) return { stablePrefix: source.slice(0, boundary), activeTail: source.slice(boundary) };
        if (!fenceLanguage.test(fence.language) || fence.language === 'math') return;
        let code = source.slice(fence.body);
        const indent = fenceIndent[fence.indent - 1];
        if (indent) code = code.replace(indent, '');
        return {
            stablePrefix: source.slice(0, fence.start), activeTail: '',
            openFence: { code, language: fence.language },
        };
    };
}

// Blank lines isolate single-line prose, ATX headings and pipe-led rows.
// These starts cannot open a fence, so inline backticks stay in the block.
// Keep containers, definitions, HTML and math on the full path.
function independentBlocks(source: string) {
    if (!source.endsWith('\n\n')) return false;
    return source.slice(0, -2).split('\n\n').every(block => {
        if (/[<>[\]$~\\]/.test(block)) return false;
        if (block.startsWith('|')) return !/\n(?!\|)/.test(block);
        return !block.includes('\n') && /^(?:#{1,6}[ \t]|(?:\*\*)?\p{L})/u.test(block);
    });
}

const ChatMermaidBlock = defineComponent({
    props: {
        code: { type: String, required: true },
        streaming: Boolean,
        allowedImagePrefixes: { type: Array as PropType<string[]>, required: true },
    },
    setup(props) {
        const local = computed(() => props.allowedImagePrefixes.length === 2
            && props.allowedImagePrefixes.includes('data:image/') && props.allowedImagePrefixes.includes('blob:'));
        if (typeof document !== 'undefined') {
            watch(local, enabled => {
                // The render retries if preparation of this private fence fails.
                if (enabled) void prepareLocalMermaid(props.code).catch(() => {});
            }, { immediate: true });
        }
        return () => h(MermaidBlock, {
            code: props.code,
            streaming: props.streaming,
            renderDiagram: local.value ? renderLocalMermaid : undefined,
        });
    },
});

export const documentationMarkdownPrefixes = ['https://', 'http://', '/'];
export const streamMarkdownComponents = { codeblock: WorkerCodeBlock, mermaid: ChatMermaidBlock };
export { useShikiHighlighter } from 'streamdown-vue';
export { getCachedHighlightHtml, prefetchCodeHighlight } from './markdown/highlight-worker-pool';

interface MarkdownPrefetchOptions extends MarkdownOptions {
    codeBlockShowLineNumbers?: boolean;
    codeBlockSelectable?: boolean;
    codeBlockHideCopy?: boolean;
    codeBlockHideDownload?: boolean;
}

function hasDefaultFenceComponents(components: Record<string, unknown>) {
    return components.codeblock === WorkerCodeBlock && components.mermaid === ChatMermaidBlock;
}

function useStaticCodeIcons() {
    const appConfig = useAppConfig();
    const nuxtApp: Partial<ReturnType<typeof useNuxtApp>> = useNuxtApp();
    const copy = useIcon('ui.copy');
    const copied = useIcon('ui.check');
    const download = useIcon('ui.download');
    return computed<CodeIcons | undefined>(() => {
        const options = appConfig.icon as Partial<RuntimeOptions> | undefined;
        const prefix = options?.cssSelectorPrefix;
        if (options?.mode !== 'css' || prefix === undefined || options.customize) return;

        const nameOptions = { cssSelectorPrefix: prefix, aliases: options.aliases ?? {}, collections: options.collections ?? null };
        const iconClass = (token: string) => {
            const name = resolveName(token, nameOptions);
            if (!nuxtApp.vueApp?.component(name)) return installCodeIconStyle(name, prefix, options.cssLayer);
        };
        return { copy: iconClass(copy.value), copied: iconClass(copied.value), download: iconClass(download.value) };
    });
}

export async function prefetchMarkdownAndCode(
    content: string,
    shikiTheme?: ShikiThemeConfig,
    options: MarkdownPrefetchOptions = {},
) {
    if (typeof document === 'undefined' || !content || needsStreamdownLatex(content)) return;
    const completed = getCompletedMarkdown(content, options);
    const theme = resolveHighlightTheme(shikiTheme);
    const settings = {
        showLineNumbers: options.codeBlockShowLineNumbers, selectable: options.codeBlockSelectable,
        hideCopy: options.codeBlockHideCopy, hideDownload: options.codeBlockHideDownload,
    };
    const pending: Promise<void>[] = [];
    for (const { code, language } of completed.fences) {
        const input = { code: fenceCode(code), language: language || 'txt', theme };
        if (getCachedHighlightHtml(input, settings) === undefined) pending.push(prefetchCodeHighlight(input, settings));
    }
    if (pending.length) {
        await Promise.all(pending);
        // Yield before parsing HTML into a cached <template> so an in-flight
        // worker reply cannot steal main-thread frames during scroll or drawer motion.
        if (document.querySelector('[role="dialog"]')) return;
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            await new Promise<void>(resolve => {
                window.requestIdleCallback(() => resolve(), { timeout: 600 });
            });
            if (document.querySelector('[role="dialog"]')) return;
        }
    }
    if (hasDefaultFenceComponents({ ...streamMarkdownComponents, ...options.components })) {
        const icons = completed.fences.length && import.meta.client && tryUseNuxtApp() ? useStaticCodeIcons().value : undefined;
        getCompletedMarkdownTemplate(completed, theme, { ...settings, icons });
    }
}

export const StreamMarkdown = defineComponent({
    name: 'StreamMarkdown',
    extends: LibraryStreamMarkdown,
    setup(props, { slots }) {
        const globalActions = inject(GLOBAL_CODE_BLOCK_ACTIONS, []);
        const staticCodeIcons = typeof document === 'undefined' ? undefined : useStaticCodeIcons();
        const systemTheme = shallowRef<ShikiThemeConfig>();
        watch(() => !props.shikiTheme, (usesSystemTheme, _, onCleanup) => {
            if (!usesSystemTheme || typeof window === 'undefined') return;
            const media = highlightColorScheme();
            const update = () => { systemTheme.value = media?.matches ? 'github-dark' : 'github-light'; };
            update();
            media?.addEventListener('change', update);
            onCleanup(() => media?.removeEventListener('change', update));
        }, { immediate: true });

        let staticRoot: HTMLElement | null = null;
        let staticTemplate: HTMLTemplateElement | undefined;
        const copiedTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
        function mountStaticContent(el: HTMLElement | null, template?: HTMLTemplateElement, dualTheme = false) {
            if (staticRoot === el && staticTemplate === template) return;
            for (const timer of copiedTimers.values()) clearTimeout(timer);
            copiedTimers.clear();
            staticRoot = el;
            staticTemplate = el ? template : undefined;
            if (el && template) {
                if (dualTheme) installDualThemeStyles(el.ownerDocument);
                el.replaceChildren(template.content.cloneNode(true));
            }
        }
        onBeforeUnmount(() => mountStaticContent(null));

        const ownsButton = (button: HTMLButtonElement) => staticRoot?.contains(button);
        async function handleCodeAction(event: MouseEvent, fences: MarkdownFence[], icons?: CodeIcons) {
            const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(codeActionSelector) : null;
            if (!button || !ownsButton(button)) return;
            const fence = fences[Number(button.dataset.or3CodeIndex)];
            if (!fence) return;
            const code = fenceCode(fence.code);
            if (button.dataset.streamdown === 'download-button') {
                downloadCodeFile(code, fence.language);
                return;
            }
            if (!await copyCodeToClipboard(code) || !ownsButton(button)) return;
            clearTimeout(copiedTimers.get(button));
            setCodeCopyState(button, true, icons);
            copiedTimers.set(button, setTimeout(() => {
                setCodeCopyState(button, false, icons);
                copiedTimers.delete(button);
            }, CODE_COPIED_MS));
        }

        let wasStreaming = false;
        let finishedStream: string | undefined;
        const components = computed(() => ({ ...streamMarkdownComponents, ...props.components }));
        const splitStreamingMarkdown = createStreamingSplitter();
        const split = computed(() => splitStreamingMarkdown(props.content));
        const stablePrefix = computed(() => split.value?.stablePrefix ?? '');
        const codeBlockProps = computed(() => ({
            theme: props.shikiTheme, actions: props.codeBlockActions,
            showLineNumbers: props.codeBlockShowLineNumbers, selectable: props.codeBlockSelectable,
            hideCopy: props.codeBlockHideCopy, hideDownload: props.codeBlockHideDownload,
        }));

        function renderFence(code: string, language: string, key?: number, streaming = false) {
            if (language === 'mermaid') return h(components.value.mermaid, {
                key, code, streaming, allowedImagePrefixes: props.allowedImagePrefixes,
            });
            return h(components.value.codeblock, {
                key, code, language, ...codeBlockProps.value,
                'data-open-fence': streaming ? 'true' : undefined,
                'data-streaming': streaming ? 'true' : undefined,
            });
        }

        function renderSegment(segment: MarkdownSegment, key?: number): VNode {
            if (segment.kind === 'static') {
                // Vue does not patch a static VNode's contents in production.
                return cloneVNode(createStaticVNode(segment.html, segment.count), { key: segment.key });
            }
            if (segment.kind === 'code' || segment.kind === 'mermaid') return renderFence(segment.code, segment.language, key);
            const custom = (props.components as Record<string, Component | string | undefined>)[segment.tag];
            const attributes = dynamicElementProps(segment, !!custom);
            const children = segment.children.map(child => renderSegment(child));
            if (!custom || typeof custom === 'string') return h(custom || segment.tag, attributes, children);
            return h(custom, attributes, children.length ? { default: () => children } : undefined);
        }

        function renderCompleted(segments: MarkdownSegment[]) {
            let fenceCount = 0;
            const nodes = segments.map(segment =>
                renderSegment(segment, segment.kind === 'code' || segment.kind === 'mermaid' ? fenceCount++ : undefined),
            );
            return { nodes, fenceCount };
        }

        // Match the completed renderer's inputs. Only fully static output can
        // be reused, so component identity matters only for dynamic segments.
        const prefixOptions = computed(() => JSON.stringify([
            props.allowedImagePrefixes, props.allowedLinkPrefixes, props.defaultOrigin,
            Object.entries(props.components).filter(([, value]) => value).map(([tag]) => tag),
        ]));
        type Prefix = ReturnType<typeof renderCompleted> & { source: string; options: string };
        const prefix = computed<Prefix>(previous => {
            const source = stablePrefix.value;
            const options = prefixOptions.value;
            // Rebase periodically to bound the number of static ranges Vue patches.
            if (previous?.source && previous.options === options
                && previous.nodes.length < 64 && source.startsWith(previous.source)) {
                const appended = source.slice(previous.source.length);
                if (independentBlocks(appended)) {
                    const { segments } = getCompletedMarkdown(appended, props);
                    const segment = segments[0];
                    if (segments.length === 1 && segment?.kind === 'static') {
                        // remark-rehype inserts one text node between root blocks.
                        // Identical paragraphs may share a cache entry but need unique keys.
                        const node = renderSegment({
                            ...segment, html: '\n' + segment.html, count: segment.count + 1, key: Symbol(),
                        });
                        return { source, options, nodes: [...previous.nodes, node], fenceCount: 0 };
                    }
                }
            }
            const segments = source ? getCompletedMarkdown(source, props).segments : [];
            const reusable = segments.length === 1 && segments[0]?.kind === 'static' && independentBlocks(source);
            return { ...renderCompleted(segments), source: reusable ? source : '', options };
        });

        return (): VNode => {
            // Keep the tail mounted through finalization. A fresh mount uses the full cache.
            if (wasStreaming && !props.parseIncompleteMarkdown) finishedStream = props.content;
            else if (props.parseIncompleteMarkdown || finishedStream !== props.content) finishedStream = undefined;
            wasStreaming = props.parseIncompleteMarkdown;
            const keepStream = wasStreaming || finishedStream === props.content;
            const useLibrary = props.remarkPlugins.length || props.rehypePlugins.length || Object.keys(slots).length
                || needsStreamdownLatex(props.content);
            const streamingSplit = !useLibrary && keepStream ? split.value : undefined;
            if (useLibrary || (wasStreaming && !streamingSplit)) {
                return h(LibraryStreamMarkdown, { ...props, components: components.value }, slots);
            }

            const className = ['streamdown-vue space-y-4', props.class, props.className].filter(Boolean).join(' ');
            let nodes: VNode[];
            if (streamingSplit) {
                const { activeTail, openFence } = streamingSplit;
                nodes = [...prefix.value.nodes];
                // The fence keeps its key when it moves into the completed prefix.
                if (openFence) {
                    nodes.push(renderFence(openFence.code, openFence.language, prefix.value.fenceCount, wasStreaming));
                } else if (activeTail.trim()) {
                    nodes.push(h(LibraryStreamMarkdown, {
                        ...props, content: activeTail, components: components.value,
                        key: 'streaming-tail', class: 'contents', className: '',
                    }));
                }
            } else {
                const completed = props.content ? getCompletedMarkdown(props.content, props) : undefined;
                if (completed && !keepStream && hasDefaultFenceComponents(components.value)
                    && !props.codeBlockActions.length && !globalActions.length && !slots.actions) {
                    const theme = props.shikiTheme || systemTheme.value || resolveHighlightTheme();
                    const icons = completed.fences.length ? staticCodeIcons?.value : undefined;
                    const template = getCompletedMarkdownTemplate(completed, theme, { ...codeBlockProps.value, icons });
                    if (template) return h('div', {
                        key: 'static',
                        class: className,
                        ref: (el: unknown) => {
                            if (el) mountStaticContent(el as HTMLElement, template,
                                typeof theme !== 'string' && completed.fences.length > 0);
                            else mountStaticContent(null);
                        },
                        onClick: (event: MouseEvent) => handleCodeAction(event, completed.fences, icons),
                    });
                }
                nodes = completed ? renderCompleted(completed.segments).nodes : [];
            }
            return h('div', {
                key: 'dynamic',
                class: className,
            }, nodes);
        };
    },
});
