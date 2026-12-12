import { defineThemeBehavior } from '../_shared/theme-behavior';
import { createRefractionMap } from './optics/refractionMap';

// The upstream displacement map samples the actual page behind the surface.
// The filter runs on its backdrop, leaving the text and pointer targets intact.
// Large panes (the dashboard dialog) are left out: a bent rim that long reads as a defect.
// The virtualized sidebar keeps its CSS frost as rows mount and unmount.
const surfaces = '.liquid-glass2-chat-dropper.chat-input-main, .document-ai-composer, .chat-empty-action, .chat-scroll-to-bottom, '
    // Tabs, the document toolbar and segmented thumbs: CSS applies the lens only in their glass states.
    + '.workspace-tab-wrap, .document-editor-toolbar, .document-inspector .inspector-tabs [role="tablist"] > div.absolute, .theme-studio-tab, .theme-mode-option';
// Glass that brightens where the pointer is (styles.css draws the light).
const lit = '.chat-empty-action, .chat-scroll-to-bottom, .liquid-glass2-chat-dropper.chat-input-main, .section-card';
const svgNS = 'http://www.w3.org/2000/svg';

const virtualLists = '.chat-message-list, .or3-scroll-slice, .sidebar-scroll';

function installRefraction(root: HTMLElement) {
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
    document.body.append(svg);
    const filters = new Map<HTMLElement, SVGFilterElement>();
    const reduced = matchMedia('(prefers-reduced-transparency: reduce)');
    let serial = 0;
    const resize = new ResizeObserver(entries => {
        for (const { target } of entries) {
            const el = target as HTMLElement;
            const filter = filters.get(el);
            if (!filter || !el.offsetWidth || !el.offsetHeight) continue;
            const w = el.offsetWidth, h = el.offsetHeight;
            // The offsets vary smoothly; bound raster work for large dashboards.
            const ratio = Math.min(1, 480 / Math.max(w, h));
            const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
            const map = createRefractionMap('rounded', w * ratio, h * ratio, radius * ratio,
                0.065, { width: window.innerWidth, height: window.innerHeight });
            if (!map) continue;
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
    });
    function release(el: HTMLElement, filter: SVGFilterElement) {
        resize.unobserve(el);
        el.style.removeProperty('--lg-lens');
        filter.remove();
        filters.delete(el);
    }
    function sync() {
        for (const [el, filter] of filters) if (!el.isConnected || reduced.matches) release(el, filter);
        if (reduced.matches) return;
        for (const el of root.querySelectorAll<HTMLElement>(surfaces)) {
            if (filters.has(el)) continue;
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
            if (record.target instanceof Element && record.target.closest(virtualLists)) continue;
            const affectsSurface = [...record.addedNodes, ...record.removedNodes].some(node =>
                node instanceof HTMLElement && (node.matches(surfaces) || node.querySelector(surfaces)));
            if (affectsSurface) {
                scheduleSync();
                break;
            }
        }
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    reduced.addEventListener('change', scheduleSync);
    return () => {
        if (syncFrame !== undefined) cancelAnimationFrame(syncFrame);
        reduced.removeEventListener('change', scheduleSync);
        mutations.disconnect();
        resize.disconnect();
        for (const [el, filter] of filters) release(el, filter);
        svg.remove();
    };
}

export default defineThemeBehavior({
    setup({ root, signal, onCleanup }) {
        const mobile = matchMedia('(max-width: 767px), (pointer: coarse)');
        let removeRefraction: (() => void) | undefined;
        const syncRefraction = () => {
            if (mobile.matches) {
                removeRefraction?.();
                removeRefraction = undefined;
            } else {
                removeRefraction ??= installRefraction(root);
            }
        };
        syncRefraction();
        mobile.addEventListener('change', syncRefraction, { signal });
        onCleanup(() => removeRefraction?.());

        let lighted: HTMLElement | null = null;
        let bounds: DOMRect | undefined;
        let latestMove: PointerEvent | undefined;
        let lightFrame: number | undefined;
        const invalidateBounds = () => { bounds = undefined; };
        const unlight = () => {
            lighted?.removeAttribute('data-lg-lit');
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
            if (!event) return;
            const el = (event.target as Element | null)?.closest<HTMLElement>(lit) ?? null;
            if (!el?.isConnected) {
                unlight();
                return;
            }

            const box = (el === lighted ? bounds : undefined) ?? el.getBoundingClientRect();
            if (el !== lighted) {
                unlight();
                lighted = el;
                el.setAttribute('data-lg-lit', '');
            }
            bounds = box;
            el.style.setProperty('--lg-px', `${event.clientX - box.left}px`);
            el.style.setProperty('--lg-py', `${event.clientY - box.top}px`);
        };
        const follow = (event: PointerEvent) => {
            if (event.pointerType !== 'mouse') return;
            latestMove = event;
            lightFrame ??= requestAnimationFrame(updateLight);
        };
        document.addEventListener('pointermove', follow, { passive: true, signal });
        document.addEventListener('pointerleave', stopFollowing, { signal });
        document.addEventListener('scroll', invalidateBounds, { capture: true, passive: true, signal });
        window.addEventListener('resize', invalidateBounds, { signal });
        return stopFollowing;
    },
});
