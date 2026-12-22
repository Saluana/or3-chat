/**
 * @module app/theme/_shared/css-selector-runtime
 *
 * Purpose:
 * Applies runtime class based selector overrides for themes.
 * This is used when theme definitions include `cssSelectors` with class values.
 *
 * Behavior:
 * - Adds classes to matched elements in small chunks to avoid frame drops
 * - Tracks applied classes per element to avoid duplicates
 *
 * Constraints:
 * - Requires `document` and runs only in the browser
 * - Only class based overrides are handled here
 *
 * Non-Goals:
 * - Replacing a full CSS engine
 * - Applying inline styles at runtime
 */

import type { CSSelectorConfig } from './types';
import { themeCssHref } from './theme-head';

/**
 * Internal cache for class application per element.
 */
export interface ThemeClassSession {
    cancel(): void;
    remove(): void;
}

const activeSessions = new Map<string, ThemeClassSession>();

/**
 * `applyThemeClasses`
 *
 * Purpose:
 * Applies class based selector overrides for a theme.
 *
 * Behavior:
 * - Ignores selectors with empty class definitions
 * - Batches DOM work to keep UI responsive
 */
export function applyThemeClasses(
    themeName: string,
    selectors: Record<string, CSSelectorConfig>
): ThemeClassSession {
    activeSessions.get(themeName)?.remove();
    const entries = Object.entries(selectors).flatMap(
        ([selector, config]) => {
            const classes = config.class?.split(/\s+/).filter(Boolean) ?? [];
            return classes.length > 0 ? [{ selector, classes }] : [];
        }
    );
    const owned = new Map<HTMLElement, Set<string>>();
    let cancelled = false;
    let frame: number | ReturnType<typeof setTimeout> | null = null;
    let additionsFrame: number | null = null;
    let observer: MutationObserver | null = null;
    const added = new Set<Element>();

    const addClasses = (element: Element, classes: string[]) => {
        if (!(element instanceof HTMLElement) || cancelled) return;
        let additions = owned.get(element);
        if (!additions) {
            additions = new Set();
            owned.set(element, additions);
        }
        for (const className of classes) {
            if (!element.classList.contains(className)) {
                element.classList.add(className);
                additions.add(className);
            }
        }
    };

    const validEntries: typeof entries = [];
    const applyEntry = ({
        selector,
        classes,
    }: {
        selector: string;
        classes: string[];
    }) => {
        try {
            const elements = document.querySelectorAll(selector);

            elements.forEach((element) => addClasses(element, classes));
            validEntries.push({ selector, classes });
        } catch (error) {
            if (import.meta.dev) {
                console.warn(
                    `[theme] Invalid CSS selector: "${selector}"`,
                    error
                );
            }
        }
    };

    const session: ThemeClassSession = {
        cancel() {
            cancelled = true;
            observer?.disconnect();
            if (additionsFrame !== null) cancelAnimationFrame(additionsFrame);
            observer = null;
            added.clear();
            if (frame !== null) {
                if (typeof frame === 'number' && typeof cancelAnimationFrame !== 'undefined') {
                    cancelAnimationFrame(frame);
                } else {
                    clearTimeout(frame as ReturnType<typeof setTimeout>);
                }
                frame = null;
            }
        },
        remove() {
            this.cancel();
            for (const [element, classes] of owned) {
                for (const className of classes) element.classList.remove(className);
            }
            owned.clear();
            if (activeSessions.get(themeName) === session) {
                activeSessions.delete(themeName);
            }
        },
    };
    activeSessions.set(themeName, session);

    if (entries.length === 0) return session;

    const observeAdditions = () => {
        if (typeof MutationObserver === 'undefined' || cancelled) return;
        let pending = false;
        const flush = () => {
            additionsFrame = null;
            pending = false;
            if (cancelled) return;
            // Only combine a conservative subset whose syntax cannot consume a separator.
            const combined = validEntries.length && validEntries.every(({ selector }) => /^[\w\s.#>+~*-]+$/.test(selector))
                ? `:is(${validEntries.map(({ selector }) => selector).join(',')})`
                : null;
            for (const node of added) {
                if (!node.isConnected) continue;
                if (combined && !node.matches(combined) && !node.querySelector(combined)) continue;
                for (const { selector, classes } of validEntries) {
                    if (node.matches(selector)) addClasses(node, classes);
                    node.querySelectorAll(selector).forEach((el) => addClasses(el, classes));
                }
            }
            added.clear();
        };
        observer = new MutationObserver((records) => {
            const release = (node: Element) => {
                added.delete(node);
                if (!(node instanceof HTMLElement)) return;
                const classes = owned.get(node);
                if (!classes) return;
                for (const name of classes) node.classList.remove(name);
                owned.delete(node);
            };
            for (const record of records) {
                if (record.type === 'attributes' && record.target instanceof HTMLElement) {
                    const element = record.target;
                    const classes = owned.get(element);
                    if (classes) {
                        for (const name of classes) {
                            if (!element.classList.contains(name) && element.isConnected) {
                                element.classList.add(name);
                            }
                        }
                    }
                    continue;
                }
                for (const node of record.removedNodes) {
                    if (!(node instanceof Element) || node.isConnected) continue;
                    release(node);
                    if (node.childElementCount) node.querySelectorAll('*').forEach(release);
                }
                for (const node of record.addedNodes) {
                    if (node instanceof Element && node.isConnected) added.add(node);
                }
            }
            if (pending || added.size === 0) return;
            pending = true;
            if (typeof requestAnimationFrame !== 'undefined') {
                additionsFrame = requestAnimationFrame(flush);
            } else {
                queueMicrotask(flush);
            }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    };

    observeAdditions();
    if (import.meta.test) {
        for (const entry of entries) {
            applyEntry(entry);
        }
        return session;
    }

    // Chunking execution to prevent frame drops
    let index = 0;

    const processChunk = () => {
        if (cancelled) return;
        const start = performance.now();
        // 5ms budget per frame to keep UI responsive
        while (index < entries.length && performance.now() - start < 5) {
            const entry = entries[index++];
            if (!entry) break;
            applyEntry(entry);
        }

        if (index < entries.length) {
            if (typeof requestAnimationFrame !== 'undefined') {
                frame = requestAnimationFrame(processChunk);
            } else {
                frame = setTimeout(processChunk, 0);
            }
        }
    };

    processChunk();
    return session;
}

/**
 * `removeThemeClasses`
 *
 * Purpose:
 * Removes class based selector overrides from matched elements.
 */
export function removeThemeClasses(
    themeName: string
): void {
    activeSessions.get(themeName)?.remove();
}

/** Keep the CSSOM attached. Disabling the link itself can discard it. */
export function setStylesheetActive(link: HTMLLinkElement, active: boolean) {
    // WebKit replaces the sheet on every media change. Once active, leave
    // media alone and toggle the parsed sheet until it is actually evicted.
    if (active) {
        if (link.disabled) link.disabled = false;
        if (link.media === 'not all') link.media = 'all';
    } else if (!link.sheet) {
        link.media = 'not all';
    }
    if (link.sheet) link.sheet.disabled = !active;
}

/** A parsed sheet or a completed request is required before committing. */
export function createStylesheetLoader() {
    const pending = new Map<string, Promise<void>>();
    function stage(key: string, existing: HTMLLinkElement | undefined, create: () => HTMLLinkElement) {
        const flight = pending.get(key);
        if (flight) return flight;
        if (existing?.disabled) {
            existing.media = 'not all';
            existing.disabled = false;
        }
        if (existing?.sheet) return Promise.resolve();
        // SSR may already have emitted an error. Replace an unverified tag to
        // guarantee a fresh load/error event even after cache eviction.
        const link = create();
        link.rel = 'stylesheet';
        link.media = 'not all';
        const request = new Promise<void>((resolve, reject) => {
            link.onload = () => resolve();
            link.onerror = () => {
                link.remove();
                reject(new Error(`Failed to load stylesheet "${link.href}"`));
            };
            if (existing) existing.remove();
            document.head.appendChild(link);
        }).finally(() => {
            link.onload = link.onerror = null;
            if (pending.get(key) === request) pending.delete(key);
        });
        pending.set(key, request);
        return request;
    }
    return { stage, reset: () => pending.clear() };
}

const standalone = createStylesheetLoader();
function selectorLink(name: string) {
    return document.querySelector<HTMLLinkElement>(`link[data-theme-css="${name}"]`);
}

export async function loadThemeCSS(
    themeName: string, buildId?: string,
    options: { required?: boolean; stageOnly?: boolean } = {}
): Promise<void> {
    try {
        await standalone.stage(themeName, selectorLink(themeName) ?? undefined, () => {
            const link = document.createElement('link');
            link.href = import.meta.dev
                ? `/themes/${themeName}.css?t=${Date.now()}`
                : themeCssHref(themeName, buildId);
            link.setAttribute('data-theme-css', themeName);
            return link;
        });
        if (!options.stageOnly) activateThemeCSS(themeName);
    } catch (error) {
        if (options.required) throw error;
    }
}

export function activateThemeCSS(themeName: string): void {
    const link = selectorLink(themeName);
    if (link) setStylesheetActive(link, true);
}

export function deactivateThemeCSS(themeName: string): void {
    const link = selectorLink(themeName);
    if (link) setStylesheetActive(link, false);
}

/**
 * `unloadThemeCSS`
 *
 * Purpose:
 * Removes a previously loaded theme CSS link.
 */
export function unloadThemeCSS(themeName: string): void {
    const link = document.querySelector(`link[data-theme-css="${themeName}"]`);

    if (link) {
        link.remove();
    }
}
