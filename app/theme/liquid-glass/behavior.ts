import { defineThemeBehavior } from '../_shared/theme-behavior';
import { createRefractionMap, type RefractionMap } from './optics/refractionMap';

// The upstream displacement map samples the actual page behind the surface.
// The filter runs on its backdrop, leaving the text and pointer targets intact.
// Large panes (the dashboard dialog) are left out: a bent rim that long reads as a defect.
// The virtualized sidebar keeps its CSS frost as rows mount and unmount.
const surfaces = '.liquid-glass2-chat-dropper.chat-input-main, .document-ai-composer, .chat-empty-action, .chat-scroll-to-bottom, '
    // Tabs, the document toolbar and segmented thumbs: CSS applies the lens only in their glass states.
    + '.workspace-tab-wrap:is(.is-active, .is-visible), .document-editor-toolbar, .document-inspector .inspector-tabs [role="tablist"] > div.absolute, .theme-studio-tab, .theme-mode-option';
// Glass that brightens where the pointer is (styles.css draws the light).
const lit = '.chat-empty-action, .chat-scroll-to-bottom, .liquid-glass2-chat-dropper.chat-input-main, .section-card';
const svgNS = 'http://www.w3.org/2000/svg';

const virtualLists = '.chat-message-list, .or3-scroll-slice, .sidebar-scroll';

function installRefraction(root: HTMLElement, invalidateBounds: () => void) {
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
    document.body.append(svg);
    const filters = new Map<HTMLElement, SVGFilterElement>();
    const pending = new Set<HTMLElement>();
    const maps = new Map<string, RefractionMap>();
    let redraw: number | undefined;
    let serial = 0;
    function renderLenses() {
        redraw = undefined;
        const basis = { width: window.innerWidth, height: window.innerHeight };
        const measurements: Array<{
            el: HTMLElement; filter: SVGFilterElement; w: number; h: number; radius: number;
        }> = [];
        for (const el of pending) {
            const filter = filters.get(el);
            if (!filter || !el.isConnected) continue;
            const w = el.offsetWidth, h = el.offsetHeight;
            if (!w || !h) continue;
            const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
            measurements.push({ el, filter, w, h, radius });
        }
        for (const { el, filter, w, h, radius } of measurements) {
            // Equal-sized cards and revisited tabs share the same displacement PNG.
            const key = [w, h, radius, basis.width, basis.height].join(':');
            let map = maps.get(key);
            if (!map) {
                const ratio = Math.min(1, 480 / Math.max(w, h));
                const image = createRefractionMap('rounded', w * ratio, h * ratio, radius * ratio, 0.065, basis);
                if (!image) continue;
                if (maps.size >= 16) maps.clear();
                maps.set(key, image);
                map = image;
            }
            const picture = document.createElementNS(svgNS, 'feImage');
            picture.setAttribute('href', map.href);
            picture.setAttribute('width', String(w));
            picture.setAttribute('height', String(h));
            picture.setAttribute('preserveAspectRatio', 'none');
            picture.setAttribute('result', 'offsets');
            const bend = document.createElementNS(svgNS, 'feDisplacementMap');
            for (const [name, value] of Object.entries({ in: 'SourceGraphic', in2: 'offsets',
                scale: String(map.scale), xChannelSelector: 'R', yChannelSelector: 'G' })) bend.setAttribute(name, value);
            filter.replaceChildren(picture, bend);
            el.style.setProperty('--lg-lens', `url("#${filter.id}")`);
        }
        pending.clear();
    }
    const resize = new ResizeObserver(entries => {
        // A growing draft moves the composer's top edge without a window resize.
        invalidateBounds();
        // Keep the CSS frost while a pane is being dragged. Rasterizing every
        // intermediate size blocks pointer input and stretches the old lens.
        for (const { target } of entries) {
            const el = target as HTMLElement;
            if (!filters.has(el) || pending.has(el)) continue;
            el.style.removeProperty('--lg-lens');
            pending.add(el);
        }
        if (!pending.size) return;
        window.clearTimeout(redraw);
        redraw = window.setTimeout(renderLenses, 80);
    });
    function release(el: HTMLElement, filter: SVGFilterElement) {
        resize.unobserve(el);
        pending.delete(el);
        el.style.removeProperty('--lg-lens');
        filter.remove();
        filters.delete(el);
    }
    function sync() {
        // Cached chats stay mounted and resize with the visible pane.
        for (const [el, filter] of filters) {
            if (!el.isConnected || !el.matches(surfaces) || el.closest('.workspace-pane-cached-hidden')) release(el, filter);
        }
        for (const el of root.querySelectorAll<HTMLElement>(surfaces)) {
            if (filters.has(el) || el.closest('.workspace-pane-cached-hidden')) continue;
            const filter = document.createElementNS(svgNS, 'filter');
            filter.id = 'or3-liquid-lens-' + ++serial;
            filter.setAttribute('color-interpolation-filters', 'sRGB');
            for (const [key, value] of Object.entries({ x: '0%', y: '0%', width: '100%', height: '100%' })) filter.setAttribute(key, value);
            svg.append(filter);
            filters.set(el, filter);
            resize.observe(el);
        }
    }
    sync();
    let syncFrame: number | undefined;
    function scheduleSync() {
        if (syncFrame !== undefined) return;
        syncFrame = requestAnimationFrame(() => {
            syncFrame = undefined;
            sync();
        });
    }

    const mutations = new MutationObserver(records => {
        if (syncFrame !== undefined) return;
        for (const record of records) {
            if (record.type === 'attributes') {
                if (record.target instanceof Element && record.target.matches('.workspace-pane-cached-view, .workspace-tab')) {
                    scheduleSync();
                    break;
                }
                continue;
            }
            if (record.target instanceof Element && record.target.closest(virtualLists)) continue;
            const affectsSurface = [...record.addedNodes, ...record.removedNodes].some(node =>
                node instanceof HTMLElement && (node.matches(surfaces) || node.querySelector(surfaces)));
            if (affectsSurface) {
                scheduleSync();
                break;
            }
        }
    });
    // Switching cached views changes inert and aria-controls without remounting.
    mutations.observe(document.body, { childList: true, subtree: true, attributeFilter: ['inert', 'aria-controls'] });
    return () => {
        if (syncFrame !== undefined) cancelAnimationFrame(syncFrame);
        window.clearTimeout(redraw);
        mutations.disconnect();
        resize.disconnect();
        for (const [el, filter] of filters) release(el, filter);
        svg.remove();
    };
}

export default defineThemeBehavior({
    setup({ root, signal, onCleanup, prefersReducedMotion }) {
        const skipEffects = matchMedia('(max-width: 767px), (pointer: coarse), (prefers-reduced-transparency: reduce)');
        let bounds: DOMRect | undefined;
        const invalidateBounds = () => { bounds = undefined; };
        let removeRefraction: (() => void) | undefined;
        const syncRefraction = () => {
            if (skipEffects.matches) {
                removeRefraction?.();
                removeRefraction = undefined;
            } else {
                removeRefraction ??= installRefraction(root, invalidateBounds);
            }
        };
        syncRefraction();
        skipEffects.addEventListener('change', syncRefraction, { signal });
        onCleanup(() => removeRefraction?.());

        let lighted: HTMLElement | null = null;
        let latestMove: PointerEvent | undefined;
        let lightFrame: number | undefined;
        const unlight = () => {
            lighted?.removeAttribute('data-lg-lit');
            lighted?.style.removeProperty('--lg-px');
            lighted?.style.removeProperty('--lg-py');
            lighted = null;
            invalidateBounds();
        };
        const stopFollowing = () => {
            if (lightFrame !== undefined) cancelAnimationFrame(lightFrame);
            lightFrame = undefined;
            latestMove = undefined;
            unlight();
        };
        const updateLight = () => {
            lightFrame = undefined;
            const event = latestMove;
            latestMove = undefined;
            if (!event || prefersReducedMotion()) return unlight();
            const el = (event.target as Element | null)?.closest<HTMLElement>(lit) ?? null;
            if (!el?.isConnected) {
                unlight();
                return;
            }

            const box = (el === lighted ? bounds : undefined) ?? el.getBoundingClientRect();
            if (!box.width || !box.height) return unlight();
            if (el !== lighted) {
                unlight();
                lighted = el;
                el.setAttribute('data-lg-lit', '');
            }
            bounds = box;
            // Viewport coordinates already include the user's interface zoom.
            el.style.setProperty('--lg-px', `${100 * (event.clientX - box.left) / box.width}%`);
            el.style.setProperty('--lg-py', `${100 * (event.clientY - box.top) / box.height}%`);
        };
        const follow = (event: PointerEvent) => {
            if (event.pointerType !== 'mouse' || skipEffects.matches) return;
            if (prefersReducedMotion()) return stopFollowing();
            latestMove = event;
            lightFrame ??= requestAnimationFrame(updateLight);
        };
        skipEffects.addEventListener('change', stopFollowing, { signal });
        document.addEventListener('pointermove', follow, { passive: true, signal });
        document.addEventListener('pointerleave', stopFollowing, { signal });
        document.addEventListener('scroll', invalidateBounds, { capture: true, passive: true, signal });
        window.addEventListener('resize', invalidateBounds, { signal });
        return stopFollowing;
    },
});
