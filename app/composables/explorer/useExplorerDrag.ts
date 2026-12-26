import { onScopeDispose, ref, type Directive, type Ref } from 'vue';

type DragRow = {
    source?: string;
    destination?: string | null;
    label?: string;
    /** Destination name for the preview and announcement when it differs from the row's own label. */
    target?: string;
    hover?: () => void;
};

export function useExplorerDrag(options: {
    enabled: Readonly<Ref<boolean>>;
    viewport: Readonly<Ref<HTMLElement | null>>;
    rootTarget?: () => HTMLElement | null | undefined;
    start: (id: string) => void;
    move: (destination: string | null) => void;
    /** Rejects destinations that would be a no-op or invalid, so no indicator is shown for them. */
    accepts?: (destination: string | null) => boolean;
    /** Number of rows being moved, shown on the preview when above one. */
    count?: () => number;
    /** Opt in to touch holds and insertion between siblings. */
    touch?: {
        cancel: () => void;
        canInsert: (key: string, after: boolean) => boolean;
        insert: (key: string, after: boolean) => void;
    };
}) {
    const rows = new WeakMap<HTMLElement, DragRow>();
    const announcement = ref('');
    const dragging = ref(false);
    /** Destination under the pointer: a folder id, null for the root, undefined for none. */
    const over = ref<string | null>();
    let cancel: (() => void) | undefined;

    function begin(event: PointerEvent) {
        const sourceElement = event.currentTarget as HTMLElement;
        const row = rows.get(sourceElement);
        const source = row?.source;
        if (!source || !options.enabled.value || !event.isPrimary || event.button !== 0) return;
        const touch = event.pointerType === 'touch';
        if (touch && !options.touch) return;
        if ((event.target as Element).closest('input, textarea, button[aria-haspopup], button[aria-expanded], [data-no-drag]')) return;
        cancel?.();
        const root = options.rootTarget?.();
        if (root) rows.set(root, { destination: null, label: root.textContent.trim() });
        const listeners = new AbortController();
        const capture = { capture: true, signal: listeners.signal };
        let preview: HTMLElement | undefined;
        let hint: HTMLElement | undefined;
        let zoom = 1;
        let target: HTMLElement | null = null;
        let timer: ReturnType<typeof setTimeout>;
        let frame = 0;
        let x = event.clientX, y = event.clientY;
        let hold: ReturnType<typeof setTimeout> | undefined;
        let inserted: { key: string; after: boolean } | undefined;
        let travelled = !touch;
        let committed = false;
        function highlight(next: HTMLElement | null, edge?: 'before' | 'after') {
            if (target === next && target?.dataset.insert === edge) return;
            if (target) {
                delete target.dataset.explorerDrop;
                delete target.dataset.insert;
            }
            inserted = undefined;
            clearTimeout(timer);
            target = next;
            const row = target ? rows.get(target) : undefined;
            over.value = edge ? undefined : row?.destination;
            if (edge && target && row?.source) {
                inserted = { key: row.source, after: edge === 'after' };
                target.dataset.insert = edge;
                announcement.value = 'Move ' + edge + ' ' + row.label;
                preview?.removeAttribute('data-has-target');
                return;
            }
            if (hint) hint.textContent = row ? row.target ?? row.label ?? '' : '';
            preview?.toggleAttribute('data-has-target', !!row);
            if (!target) return;
            target.dataset.explorerDrop = 'true';
            announcement.value = 'Move to ' + (row?.target ?? row?.label);
            if (row?.hover) timer = setTimeout(row.hover, 600);
        }
        function update() {
            // The shell zooms <body>, which also scales the preview's offsets; divide so it tracks the pointer.
            if (preview) {
                const left = touch ? Math.max(8, Math.min(x - 48, innerWidth - preview.offsetWidth * zoom - 8)) : x + 16;
                const top = touch ? (y < 80 ? y + 46 : y - 72) : y + 18;
                preview.style.transform = `translate3d(${left / zoom}px, ${top / zoom}px, 0)`;
            }
            if (!travelled) return;
            let element = document.elementFromPoint(x, y) as HTMLElement | null;
            const viewport = options.viewport.value;
            if (viewport && element && viewport.contains(element)) {
                // Hit-test the visible edges, including clipping by a shorter surrounding pane.
                if (!viewport.contains(document.elementFromPoint(x, y - 24))) viewport.scrollTop -= 8;
                else if (!viewport.contains(document.elementFromPoint(x, y + 24))) viewport.scrollTop += 8;
            }
            while (element && rows.get(element)?.destination === undefined) element = element.parentElement;
            const candidate = element && rows.get(element);
            let valid = candidate && candidate.source !== source
                && (!options.accepts || options.accepts(candidate.destination ?? null));
            let edge: 'before' | 'after' | undefined;
            if (touch && element && candidate?.source && candidate.source !== source) {
                const rect = element.getBoundingClientRect();
                const fraction = (y - rect.top) / rect.height;
                // Reserve the middle of a folder for moving inside it.
                if (candidate.source !== candidate.destination || fraction < .24 || fraction > .76) {
                    const after = fraction >= .5;
                    if (options.touch?.canInsert(candidate.source, after)) edge = after ? 'after' : 'before';
                    // A no-op at the edge must not become a move inside the folder.
                    else if (candidate.source === candidate.destination) valid = false;
                }
            }
            highlight(valid || edge ? element : null, edge);
            frame = requestAnimationFrame(update);
        }
        function finish() {
            if (touch && dragging.value && !committed) options.touch?.cancel();
            clearTimeout(hold);
            preview?.remove();
            delete document.documentElement.dataset.explorerDragging;
            listeners.abort();
            cancelAnimationFrame(frame);
            highlight(null);
            if (root) rows.delete(root);
            dragging.value = false;
            cancel = undefined;
        }
        cancel = finish;
        const lift = () => {
            if (!options.enabled.value || rows.get(sourceElement)?.source !== source) return finish();
            dragging.value = true;
            options.start(source);
            document.documentElement.dataset.explorerDragging = 'true';
            preview = buildPreview(sourceElement, row.label ?? 'Move', options.count?.() ?? 1);
            hint = preview.querySelector<HTMLElement>('.explorer-drag-preview__hint') ?? undefined;
            document.body.append(preview);
            zoom = Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
            update();
        };
        if (touch) {
            hold = setTimeout(lift, 420);
            // Leave native scrolling untouched until the hold succeeds.
            window.addEventListener('touchmove', move => {
                if (dragging.value && move.cancelable) move.preventDefault();
            }, { ...capture, passive: false });
            window.addEventListener('touchstart', start => {
                if (start.touches.length > 1) finish();
            }, capture);
            sourceElement.addEventListener('contextmenu', menu => menu.preventDefault(), capture);
        }
        window.addEventListener('pointermove', move => {
            if (move.pointerId !== event.pointerId) return;
            x = move.clientX; y = move.clientY;
            const distance = Math.hypot(x - event.clientX, y - event.clientY);
            if (touch) {
                if (distance < 9 || travelled) return;
                if (!dragging.value) return finish();
                travelled = true;
                update();
            } else if (!dragging.value && distance >= 5) lift();
            if (dragging.value) move.preventDefault();
        }, capture);
        window.addEventListener('pointerup', up => {
            if (up.pointerId !== event.pointerId) return;
            const active = dragging.value;
            if (active) {
                x = up.clientX; y = up.clientY;
                cancelAnimationFrame(frame);
                update();
            }
            const insertion = inserted;
            const destination = target && rows.get(target);
            committed = options.enabled.value && (!!insertion || destination?.destination !== undefined);
            finish();
            if (!active) return;
            // Browsers dispatch a click after pointerup even when both land on the source.
            const suppress = (click: MouseEvent) => { click.preventDefault(); click.stopImmediatePropagation(); };
            window.addEventListener('click', suppress, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', suppress, true), 0);
            if (!committed) return;
            if (insertion) options.touch?.insert(insertion.key, insertion.after);
            else if (destination?.destination !== undefined) options.move(destination.destination);
        }, capture);
        window.addEventListener('pointercancel', finish, capture);
        // Bubble phase: a captured listener would also see the focus moving off another element on press.
        window.addEventListener('blur', finish, { signal: listeners.signal });
        window.addEventListener('keydown', key => { if (key.key === 'Escape') finish(); }, capture);
        window.addEventListener('dragstart', native => native.preventDefault(), capture);
    }
    function buildPreview(source: HTMLElement, label: string, count: number) {
        const card = document.createElement('div');
        card.className = 'explorer-drag-preview';
        card.setAttribute('aria-hidden', 'true');
        const head = document.createElement('div');
        head.className = 'explorer-drag-preview__head';
        const icon = source.querySelector('[data-explorer-drag-handle]')?.cloneNode(true) as HTMLElement | undefined;
        if (icon) { icon.removeAttribute('data-explorer-drag-handle'); icon.classList.add('explorer-drag-preview__icon'); head.append(icon); }
        const name = document.createElement('span');
        name.className = 'explorer-drag-preview__label';
        name.textContent = label;
        head.append(name);
        if (count > 1) {
            const badge = document.createElement('span');
            badge.className = 'explorer-drag-preview__count';
            badge.textContent = String(count);
            head.append(badge);
        }
        const line = document.createElement('div');
        line.className = 'explorer-drag-preview__hint';
        card.append(head, line);
        return card;
    }
    const directive: Directive<HTMLElement, DragRow | false> = {
        mounted(el, { value }) {
            if (value) rows.set(el, value);
            el.addEventListener('pointerdown', begin);
        },
        updated(el, { value }) {
            if (value) rows.set(el, value);
            else rows.delete(el);
        },
        unmounted(el) { rows.delete(el); el.removeEventListener('pointerdown', begin); },
    };
    onScopeDispose(() => cancel?.());
    return { directive, announcement, dragging, over };
}
