import type { ShikiThemeConfig } from 'streamdown-vue';
import { shikiGrammarLoaders, type ShikiDefinition, type ShikiGrammarId } from './shiki-grammars';

export interface HighlightInput {
    code: string;
    language: string;
    theme: ShikiThemeConfig;
}
export interface HighlightRequest extends HighlightInput { id: number; blockId: number }
export type HighlightWorkerMessage = HighlightRequest | { release: number } | { grammar: ShikiGrammarId; definition?: ShikiDefinition };
export type HighlightResponse = { id: number; html: string } | { id: number; failed: true } | { grammar: ShikiGrammarId };

export interface HighlightOptions {
    showLineNumbers?: boolean;
    selectable?: boolean;
}

const MAX_HIGHLIGHT_CACHE = 500;
const MAX_CACHE_CHARS = 4 * 1024 * 1024;
const highlightCache = new Map<string, string>();
let cacheChars = 0;

export function highlightThemeKey(theme: ShikiThemeConfig) {
    return JSON.stringify(typeof theme === 'string' ? theme : [theme.light, theme.dark]);
}

export function highlightColorScheme(): MediaQueryList | undefined {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : undefined;
}

export function resolveHighlightTheme(theme?: ShikiThemeConfig): ShikiThemeConfig {
    return theme || (highlightColorScheme()?.matches
        ? 'github-dark' : 'github-light');
}

export function fenceCode(code: string) {
    return code.replace(/\r?\n$/, '').replace(/\r\n/g, '\n');
}

function cacheKey(input: HighlightInput, { showLineNumbers, selectable = true }: HighlightOptions) {
    return `${JSON.stringify(input.language)}\0${highlightThemeKey(input.theme)}\0${+!!showLineNumbers}\0${+selectable}\0${input.code}`;
}

export function getCachedHighlightHtml(input: HighlightInput, options: HighlightOptions = {}) {
    const key = cacheKey(input, options);
    const html = highlightCache.get(key);
    if (html !== undefined) {
        highlightCache.delete(key);
        highlightCache.set(key, html);
    }
    return html;
}

export function cacheHighlightHtml(input: HighlightInput, options: HighlightOptions, html: string) {
    const key = cacheKey(input, options);
    const chars = key.length + html.length;
    if (chars > MAX_CACHE_CHARS) return;
    const previous = highlightCache.get(key);
    if (previous !== undefined) {
        highlightCache.delete(key);
        cacheChars -= key.length + previous.length;
    }
    highlightCache.set(key, html);
    cacheChars += chars;
    while (highlightCache.size > MAX_HIGHLIGHT_CACHE || cacheChars > MAX_CACHE_CHARS) {
        const [oldKey, oldHtml] = highlightCache.entries().next().value!;
        highlightCache.delete(oldKey);
        cacheChars -= oldKey.length + oldHtml.length;
    }
}

export function codeLineNumber(number: number) {
    return `<span class="code-line-number select-none opacity-60 pr-4 text-xs" data-line-number data-streamdown="code-line-number">${number}</span>`;
}

export function formatHighlightHtml(html: string, { showLineNumbers, selectable = true }: HighlightOptions) {
    let line = 0;
    const formatted = showLineNumbers
        ? html.replace(/<span class="line([^"]*)">/g, (tag) => tag + codeLineNumber(++line))
        : html;
    return formatted.replace(/<pre\b([^>]*)>/, (_tag, attributes: string) => {
        attributes = attributes.replace(/ style="([^"]*)"/, (_style, declarations: string) => {
            const foreground = declarations.split(/;\s*/).filter(part => part && !/background(-color)?\s*:/i.test(part));
            return foreground.length ? ` style="${foreground.join('; ')}"` : '';
        });
        if (!selectable) attributes = attributes.includes('class="')
            ? attributes.replace('class="', 'class="select-none ') : `${attributes} class="select-none"`;
        return `<pre${attributes.includes('data-streamdown=') ? '' : ' data-streamdown="pre"'}${attributes}>`;
    }).replace(/<code(?![^>]*data-streamdown=)\b/, '<code data-streamdown="code"');
}

type Consumer = {
    promise: Promise<string>;
    resolve: (html: string) => void;
    reject: (error: Error) => void;
};
type Task = {
    key: string;
    input: HighlightRequest;
    consumers: Map<number, Consumer>;
};

// Tokenization is serial. Reserve the next slot for a visible block whenever
// possible and keep at most one queued snapshot per visible lease.
const MAX_QUEUED = 64;
const MAX_CODE_LENGTH = 250_000;
const JOB_TIMEOUT_MS = 20_000;
const IDLE_TERMINATE_MS = 30_000;
const PREFETCH_OWNER = 0;

export function createHighlightWorkerPool(createWorker: () => Worker) {
    const owners = new Set<number>();
    const tasks = new Map<string, Task>();
    const high = new Map<string, Task>();
    const low = new Map<string, Task>();
    const queuedByOwner = new Map<number, Task>();
    let worker: Worker | undefined;
    let active: Task | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let nextId = 0;
    let nextBlockId = 0;
    let disposed = false;
    let failed = false;
    const unavailable = () => new Error('Syntax highlighting unavailable');

    function reset(markFailed = false) {
        failed = markFailed && owners.size > 0;
        clearTimeout(idleTimer);
        idleTimer = undefined;
        clearTimeout(timeout);
        timeout = undefined;
        worker?.terminate();
        worker = undefined;
        for (const task of tasks.values()) {
            for (const consumer of task.consumers.values()) consumer.reject(unavailable());
        }
        active = undefined;
        tasks.clear();
        high.clear();
        low.clear();
        queuedByOwner.clear();
    }

    function removeQueued(task: Task) {
        high.delete(task.key);
        low.delete(task.key);
        for (const owner of task.consumers.keys()) {
            if (owner !== PREFETCH_OWNER) queuedByOwner.delete(owner);
        }
    }

    function detach(task: Task, owner: number) {
        task.consumers.get(owner)?.reject(unavailable());
        task.consumers.delete(owner);
        if (task === active) return;
        queuedByOwner.delete(owner);
        if (!task.consumers.size) {
            removeQueued(task);
            tasks.delete(task.key);
        } else if (task.consumers.size === 1 && task.consumers.has(PREFETCH_OWNER) && high.delete(task.key)) {
            low.set(task.key, task);
        }
    }

    function idleWhenUnused() {
        if (owners.size || active || high.size || low.size || idleTimer) return;
        if (failed || !worker) reset();
        else idleTimer = setTimeout(() => reset(), IDLE_TERMINATE_MS);
    }

    function releaseBlock(blockId: number) {
        if (blockId === PREFETCH_OWNER) return;
        try { worker?.postMessage({ release: blockId } satisfies HighlightWorkerMessage); }
        catch { reset(true); }
    }

    function pump() {
        if (active || disposed) return;
        const next = high.values().next().value ?? low.values().next().value;
        if (!next) { idleWhenUnused(); return; }
        removeQueued(next);
        // A queued job may have changed owners while waiting or been promoted
        // from prefetch. Use a visible lease's incremental highlighter if able.
        next.input.blockId = [...next.consumers.keys()].find(id => id !== PREFETCH_OWNER) ?? PREFETCH_OWNER;
        active = next;
        try {
            if (!worker) {
                const instance = createWorker();
                worker = instance;
                instance.onmessage = (event: MessageEvent<HighlightResponse | null | undefined>) => {
                    const finished = active;
                    const data = event.data;
                    if (worker !== instance || !finished) return;
                    if (data && 'grammar' in data) {
                        const { grammar } = data;
                        const loader = Object.hasOwn(shikiGrammarLoaders, grammar) ? shikiGrammarLoaders[grammar] : undefined;
                        void Promise.resolve().then(() => loader?.()).then(module => module?.default, () => undefined)
                            .then(definition => {
                                if (worker === instance) instance.postMessage({ grammar, definition } satisfies HighlightWorkerMessage);
                            }).catch(fail);
                        return;
                    }
                    if (data?.id !== finished.input.id) return;
                    clearTimeout(timeout);
                    timeout = undefined;
                    active = undefined;
                    tasks.delete(finished.key);
                    for (const consumer of finished.consumers.values()) {
                        if ('html' in data && typeof data.html === 'string') consumer.resolve(data.html);
                        else consumer.reject(unavailable());
                    }
                    if (!owners.has(finished.input.blockId)) releaseBlock(finished.input.blockId);
                    pump();
                };
                const fail = () => { if (worker === instance) reset(true); };
                instance.onerror = fail;
                instance.onmessageerror = fail;
            }
            timeout = setTimeout(() => reset(true), JOB_TIMEOUT_MS);
            worker.postMessage(next.input);
        } catch {
            reset(true);
        }
    }

    function enqueue(input: HighlightInput, owner: number): Promise<string> {
        if (disposed || failed || input.code.length > MAX_CODE_LENGTH) return Promise.reject(unavailable());
        const key = `${JSON.stringify(input.language)}\0${highlightThemeKey(input.theme)}\0${input.code}`;
        let task = tasks.get(key);
        const previous = queuedByOwner.get(owner);
        if (previous && previous !== task) detach(previous, owner);
        const existing = task?.consumers.get(owner);
        if (existing) return existing.promise;
        if (owner !== PREFETCH_OWNER && task !== active && queuedByOwner.size >= MAX_QUEUED) {
            return Promise.reject(unavailable());
        }
        if (!task && high.size + low.size >= MAX_QUEUED) {
            const evicted = owner !== PREFETCH_OWNER ? low.values().next().value : undefined;
            if (!evicted) return Promise.reject(unavailable());
            detach(evicted, PREFETCH_OWNER);
        }
        clearTimeout(idleTimer);
        idleTimer = undefined;
        if (!task) {
            // Snapshot reactive themes into cloneable worker data.
            const theme = typeof input.theme === 'string' ? input.theme
                : { light: input.theme.light, dark: input.theme.dark };
            task = { key, input: { ...input, theme, id: ++nextId, blockId: owner }, consumers: new Map() };
            tasks.set(key, task);
        }
        let resolve!: Consumer['resolve'];
        let reject!: Consumer['reject'];
        const promise = new Promise<string>((onResolve, onReject) => {
            resolve = onResolve;
            reject = onReject;
        });
        task.consumers.set(owner, { promise, resolve, reject });
        if (task !== active) {
            if (owner === PREFETCH_OWNER) {
                if (!high.has(key)) low.set(key, task);
            } else {
                low.delete(key);
                high.set(key, task);
                queuedByOwner.set(owner, task);
            }
        }
        pump();
        return promise;
    }

    return {
        prefetch: (input: HighlightInput) => enqueue(input, PREFETCH_OWNER),
        acquire() {
            const owner = ++nextBlockId;
            let cleared = false;
            if (!disposed) owners.add(owner);
            clearTimeout(idleTimer);
            idleTimer = undefined;
            return {
                highlight(input: HighlightInput) {
                    cleared = false;
                    return owners.has(owner) ? enqueue(input, owner) : Promise.reject(unavailable());
                },
                // Forget the token tree without retiring the warm worker or
                // interrupting a request shared with another visible block.
                clearState() {
                    if (!cleared && owners.has(owner) && active?.input.blockId !== owner && !queuedByOwner.has(owner)) {
                        cleared = true;
                        releaseBlock(owner);
                    }
                },
                release() {
                    if (!owners.delete(owner)) return;
                    const queued = queuedByOwner.get(owner);
                    if (queued) detach(queued, owner);
                    if (active?.consumers.has(owner)) detach(active, owner);
                    // The job may still serve another lease. Release its worker
                    // state after the response if it started with this block ID.
                    if (!cleared && active?.input.blockId !== owner) releaseBlock(owner);
                    idleWhenUnused();
                },
            };
        },
        dispose() {
            disposed = true;
            owners.clear();
            reset();
        },
    };
}

export const highlightWorkerPool = createHighlightWorkerPool(() => new Worker(
    new URL('../../workers/markdown-highlight.worker.ts', import.meta.url),
    { type: 'module' },
));
if (import.meta.hot) import.meta.hot.dispose(() => highlightWorkerPool.dispose());

export async function prefetchCodeHighlight(input: HighlightInput, options: HighlightOptions = {}) {
    if (typeof Worker === 'undefined' || getCachedHighlightHtml(input, options) !== undefined) return;
    try {
        const html = await highlightWorkerPool.prefetch(input);
        cacheHighlightHtml(input, options, formatHighlightHtml(html, options));
    } catch {
        // Prefetch is opportunistic. The visible block owns retry and fallback.
    }
}
