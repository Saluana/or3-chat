import type { Element, ElementContent, Properties, Root, RootContent, Text } from 'hast';
import { toHtml } from 'hast-util-to-html';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { preloadMath, type ShikiThemeConfig } from 'streamdown-vue';
import { unified } from 'unified';
import { shallowRef } from 'vue';
import { highlightedCodeBlockHtml, type CodeButtonOptions } from './code-html';
import { fenceCode, getCachedHighlightHtml, highlightThemeKey, type HighlightOptions } from './highlight-worker-pool';

export interface MarkdownOptions {
    allowedImagePrefixes?: readonly string[];
    allowedLinkPrefixes?: readonly string[];
    defaultOrigin?: string;
    components?: Record<string, unknown>;
}

export type MarkdownFence = ({ kind: 'code' } | { kind: 'mermaid' }) & {
    code: string;
    language: string;
};
type DynamicElement = {
    kind: 'element';
    tag: string;
    props: Properties;
    children: MarkdownSegment[];
};
type Dynamic = MarkdownFence | DynamicElement;
type StaticElement = Element | Text;

export type MarkdownSegment = Dynamic | {
    kind: 'static';
    html: string;
    count: number;
    key: symbol;
};

const defaultPrefixes = ['https://', 'http://'];
const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath, { singleDollarTextMath: false })
    .use(remarkRehype, { allowDangerousHtml: false })
    .freeze();

const katexTransform = shallowRef<((root: Root) => Root)>();
let loadingKatex: Promise<void> | undefined;

function loadKatex() {
    loadingKatex ??= Promise.all([import('rehype-katex'), preloadMath()]).then(([{ default: katex }]) => {
        const renderer = unified().use(katex).freeze();
        katexTransform.value = root => {
            renderer.runSync(root);
            return root;
        };
    }).catch(() => {
        loadingKatex = undefined;
    });
}

// These forms use Streamdown's legacy LaTeX normalization before remark.
export const needsStreamdownLatex = (content: string) => /\\\[|\\begin\{[bpBvV]?matrix\}/.test(content);

const streamdownClasses: Record<string, string> = {
    p: 'mb-2',
    a: 'underline text-blue-600',
    code: 'bg-muted px-1.5 py-0.5 font-mono text-sm',
    ul: 'list-disc pl-6',
    ol: 'list-decimal pl-6',
    li: '',
    hr: 'my-6 border-border',
    strong: '',
    em: '',
    h1: 'text-3xl font-bold',
    h2: 'text-2xl font-bold',
    h3: 'text-xl font-semibold',
    h4: 'text-lg font-semibold',
    h5: 'font-semibold',
    h6: 'font-semibold',
    blockquote: 'border-l-4 pl-4 italic',
    table: 'w-full text-sm',
    thead: '',
    tbody: '',
    tr: '',
    th: 'border px-2 py-1',
    td: 'border px-2 py-1',
    img: '',
};

function allowedUrl(value: unknown, prefixes: readonly string[], origin?: string) {
    if (!value) return;
    let url = String(value).trim();
    if (origin) {
        try { url = new URL(url, origin).toString(); }
        catch { /* Streamdown also checks the original URL when resolution fails. */ }
    }
    const normalized = url.toLowerCase();
    if (!normalized.replace(/[\t\r\n]/g, '').startsWith('javascript:') && prefixes.some(prefix => normalized.startsWith(prefix))) return url;
}

function languageOf(node: Element) {
    const classes = node.properties.className;
    return Array.isArray(classes)
        ? classes.find(value => typeof value === 'string' && value.startsWith('language-'))?.toString().slice(9) ?? ''
        : '';
}

function hasMath(node: Root | RootContent): boolean {
    if (node.type === 'element' && node.tagName === 'code' && languageOf(node) === 'math') return true;
    return (node.type === 'root' || node.type === 'element') && node.children.some(hasMath);
}

function textContent(node: Element | ElementContent): string {
    return node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(textContent).join('') : '';
}

function partition(children: Array<StaticElement | Dynamic>): MarkdownSegment[] {
    const segments: MarkdownSegment[] = [];
    let group: StaticElement[] = [];
    function flush() {
        if (!group.length) return;
        segments.push({ kind: 'static', html: toHtml(group), count: group.length, key: Symbol() });
        group = [];
    }
    for (const child of children) {
        if ('kind' in child) {
            flush();
            segments.push(child);
        } else {
            const last = group.at(-1);
            if (child.type === 'text' && last?.type === 'text') {
                group[group.length - 1] = { type: 'text', value: last.value + child.value };
            } else group.push(child);
        }
    }
    flush();
    return segments;
}

function renderElement(tag: string, props: Properties, children: Array<StaticElement | Dynamic>, custom = false): StaticElement | Dynamic {
    if (custom || children.some(child => 'kind' in child)) {
        return { kind: 'element', tag, props, children: partition(children) };
    }
    return { type: 'element', tagName: tag, properties: props, children: children as StaticElement[] };
}

function compile(root: Root, options: MarkdownOptions, customTags: string[]) {
    const fences: MarkdownFence[] = [];
    function compileNode(node: RootContent): Array<StaticElement | Dynamic> {
        if (node.type === 'text') return node.value ? [node] : [];
        if (node.type !== 'element') return [];
        const tag = node.tagName;
        const props = { ...node.properties };
        if (tag === 'pre') {
            const code = node.children[0];
            if (code?.type === 'element' && code.tagName === 'code') {
                const language = languageOf(code);
                if (language === 'math') {
                    return [renderElement('pre', { dataStreamdown: 'math-pending' }, [code])];
                }
                const fence: MarkdownFence = { kind: language === 'mermaid' ? 'mermaid' : 'code', code: textContent(code), language };
                if (fence.kind === 'code') fences.push(fence);
                return [fence];
            }
        }

        const children = node.children.flatMap(compileNode);
        if (tag === 'a') {
            const url = allowedUrl(props.href, options.allowedLinkPrefixes ?? defaultPrefixes, options.defaultOrigin);
            if (url === undefined) return children;
            Object.assign(props, { href: url, target: '_blank', rel: 'noreferrer' });
        }
        if (tag === 'img') {
            const url = allowedUrl(props.src, options.allowedImagePrefixes ?? defaultPrefixes, options.defaultOrigin);
            if (url === undefined) return [];
            props.src = url;
        }
        if (tag === 'code' && languageOf(node) === 'math') props.dataStreamdown = 'math-pending';
        const custom = customTags.includes(tag);
        if (!custom && Object.hasOwn(streamdownClasses, tag)) {
            const existing = Array.isArray(props.className) ? props.className
                : typeof props.className === 'string' ? [props.className] : [];
            const classes = [...existing, streamdownClasses[tag]!].filter(Boolean);
            props.className = classes.length ? classes : undefined;
            props.dataStreamdown = tag === 'code' ? 'inline-code' : tag;
        }
        const element = renderElement(tag, props, children, custom);
        return tag === 'table' && !custom
            ? [renderElement('div', { className: ['overflow-x-auto'], dataStreamdown: 'table-wrapper' }, [element])]
            : [element];
    }

    return { segments: partition(root.children.flatMap(compileNode)), fences };
}

const MAX_DOC_CACHE = 300;
const MAX_DOC_CHARS = 4 * 1024 * 1024;
type DocumentEntry = ReturnType<typeof compile> & { key: string; pendingMath?: Root; chars: number };
const documents = new Map<string, DocumentEntry>();
let documentChars = 0;

function segmentChars(segments: MarkdownSegment[]): number {
    return segments.reduce((total, segment) => {
        switch (segment.kind) {
            case 'static': return total + segment.html.length;
            case 'element': return total + segmentChars(segment.children);
            default: return total + segment.code.length;
        }
    }, 0);
}

export function getCompletedMarkdown(content: string, options: MarkdownOptions) {
    const customTags = Object.keys(options.components ?? {}).filter(tag =>
        tag !== 'codeblock' && tag !== 'mermaid' && options.components?.[tag],
    ).sort();
    const key = JSON.stringify([
        content, options.allowedImagePrefixes ?? defaultPrefixes, options.allowedLinkPrefixes ?? defaultPrefixes,
        options.defaultOrigin, customTags,
    ]);
    let entry = documents.get(key);
    if (entry) {
        documents.delete(key);
        documentChars -= entry.chars;
    }
    if (!entry || entry.pendingMath) {
        const renderMath = katexTransform.value;
        if (!entry || renderMath) {
            let tree = entry?.pendingMath ?? processor.runSync(processor.parse(content));
            const math = hasMath(tree);
            if (math && renderMath) tree = renderMath(tree);
            const compiled = compile(tree, options, customTags);
            entry = {
                ...compiled,
                key,
                pendingMath: math && !renderMath ? tree : undefined,
                chars: key.length + segmentChars(compiled.segments),
            };
        }
        if (entry.pendingMath) loadKatex();
    }
    if (entry.chars <= MAX_DOC_CHARS) {
        documents.set(key, entry);
        documentChars += entry.chars;
        while (documents.size > MAX_DOC_CACHE || documentChars > MAX_DOC_CHARS) {
            const [oldKey, oldEntry] = documents.entries().next().value!;
            documents.delete(oldKey);
            documentChars -= oldEntry.chars;
        }
    }
    return entry;
}

const MAX_TEMPLATES = 80;
const templates = new Map<string, { template: HTMLTemplateElement; chars: number }>();
let templateChars = 0;

export function getCompletedMarkdownTemplate(
    entry: DocumentEntry,
    theme: ShikiThemeConfig,
    options: HighlightOptions & CodeButtonOptions,
) {
    if (typeof document === 'undefined' || entry.pendingMath
        || entry.segments.some(segment => segment.kind === 'element' || segment.kind === 'mermaid')) return;

    const highlights: string[] = [];
    for (const { code, language } of entry.fences) {
        const html = getCachedHighlightHtml({ code: fenceCode(code), language: language || 'txt', theme }, options);
        if (html === undefined) return;
        highlights.push(html);
    }

    const iconKey = options.icons ? JSON.stringify([options.icons.copy, options.icons.copied, options.icons.download]) : '';
    const key = `${entry.key}\0${highlightThemeKey(theme)}\0${+!!options.showLineNumbers}${+(options.selectable !== false)}${+!!options.hideCopy}${+!!options.hideDownload}\0${iconKey}`;
    const cached = templates.get(key);
    if (cached?.template.ownerDocument === document) {
        templates.delete(key);
        templates.set(key, cached);
        return cached.template;
    }

    let fullHtml = '';
    let index = 0;
    for (const segment of entry.segments) {
        if (segment.kind === 'static') fullHtml += segment.html;
        else if (segment.kind === 'code') fullHtml += highlightedCodeBlockHtml(segment.language, highlights[index]!, index++, options);
    }
    const template = document.createElement('template');
    template.innerHTML = fullHtml;
    const chars = key.length + fullHtml.length;
    if (chars <= MAX_DOC_CHARS) {
        if (cached) templateChars -= cached.chars;
        templates.delete(key);
        templates.set(key, { template, chars });
        templateChars += chars;
        while (templates.size > MAX_TEMPLATES || templateChars > MAX_DOC_CHARS) {
            const [oldKey, oldEntry] = templates.entries().next().value!;
            templates.delete(oldKey);
            templateChars -= oldEntry.chars;
        }
    }
    return template;
}

export function dynamicElementProps({ props }: DynamicElement, custom: boolean) {
    const attributes = { ...props };
    if (props.className !== undefined && !custom) {
        attributes.class = props.className;
        delete attributes.className;
    }
    for (const name of ['dataStreamdown', 'dataFootnotes', 'dataFootnoteRef', 'dataFootnoteBackref'] as const) {
        if (attributes[name] === undefined) continue;
        attributes[name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())] = attributes[name];
        delete attributes[name];
    }
    return attributes;
}
