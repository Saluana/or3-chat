import { computed, onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { PassageQuote } from './types';

/** Only the composer in the pane containing both ends of the selection owns it. */
export function usePassageSelection(root: () => HTMLElement | null, enabled: () => boolean) {
    const passage = shallowRef<Omit<PassageQuote, 'comment'> | null>(null);
    const touch = ref(false);
    const position = shallowRef({ left: 0, top: 0, above: false });
    const inComposer = ref(false);
    const editing = ref(false);
    const comment = ref('');
    let range: Range | undefined;
    let highlight: Highlight | undefined;
    let pointerType = '';
    let revealFrame = 0;
    let resizeObserver: ResizeObserver | undefined;
    let touchScroller: HTMLElement | undefined;
    const anchor = computed(() => !!passage.value && (touch.value || !inComposer.value));

    function clear() {
        if (revealFrame) cancelAnimationFrame(revealFrame);
        revealFrame = 0;
        resizeObserver?.disconnect();
        touchScroller = undefined;
        if (range && highlight) {
            highlight.delete(range);
            if (!highlight.size && CSS.highlights.get('or3-passage') === highlight) CSS.highlights.delete('or3-passage');
        }
        range = undefined;
        passage.value = null;
        editing.value = false;
        comment.value = '';
        inComposer.value = false;
    }
    function dismiss() {
        const selection = document.getSelection();
        // Do not clear the editor's caret when Safari already moved focus.
        if (range?.startContainer.isConnected && selection?.rangeCount && !selection.isCollapsed) {
            const selected = selection.getRangeAt(0);
            if (selected.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
                selected.compareBoundaryPoints(Range.END_TO_END, range) === 0) selection.removeAllRanges();
        }
        clear();
    }
    function revealOnResize() {
        if (!touchScroller || !range || revealFrame) return;
        // Let the viewport and virtual list finish their own resize first.
        revealFrame = requestAnimationFrame(() => {
            revealFrame = requestAnimationFrame(() => {
                revealFrame = 0;
                const composer = root();
                if (!touchScroller || !range?.startContainer.isConnected || !composer?.contains(document.activeElement)) return;
                const bounds = touchScroller.getBoundingClientRect();
                const top = bounds.top + 8;
                const bottom = Math.min(bounds.bottom, composer.getBoundingClientRect().top) - 12;
                if (bottom <= top) return;
                const selected = range.getBoundingClientRect();
                const target = selected.height > bottom - top ? selected.top : selected.bottom;
                const shift = selected.top < top ? selected.top - top : target > bottom ? target - bottom : 0;
                if (shift && bounds.height > 0) touchScroller.scrollTop += shift * touchScroller.clientHeight / bounds.height;
            });
        });
    }
    function restoreRange() {
        if (!range?.startContainer.isConnected || inComposer.value) return;
        const selection = document.getSelection();
        if (!selection || selection.toString() === passage.value?.text) return;
        selection.removeAllRanges();
        selection.addRange(range.cloneRange());
    }
    function locate() {
        if (!range || touch.value || inComposer.value) return;
        if (!range.startContainer.isConnected) return clear();
        const rect = range.getBoundingClientRect();
        const width = editing.value ? 336 : 96;
        const above = rect.top > (editing.value ? 140 : 50);
        position.value = {
            above,
            left: Math.max(8, Math.min(innerWidth - width - 8, rect.left)),
            top: above
                ? rect.top - 6
                : Math.min(innerHeight - (editing.value ? 146 : 52), rect.bottom + 6),
        };
    }
    function read() {
        if (!enabled()) return clear();
        const selection = document.getSelection();
        const el = root();
        const pane = el?.closest('.chat-container-root');
        if (!selection?.rangeCount || selection.isCollapsed) {
            if (!inComposer.value && !editing.value && !el?.contains(document.activeElement)) clear();
            return;
        }
        const next = selection.getRangeAt(0);
        const start = next.startContainer.parentElement?.closest('.cm-markdown-assistant');
        if (!start || !pane?.contains(start) || !start.contains(next.endContainer)) {
            // Focusing a touch composer can move the browser selection away
            // from the passage without dismissing OR3's saved highlight.
            if (!(touch.value && inComposer.value) && !editing.value && !el?.contains(next.startContainer)) clear();
            return;
        }
        const message = start.closest<HTMLElement>('[data-msg-id]');
        const text = selection.toString();
        if (!message?.dataset.msgId || !text.trim()) return clear();
        const prefix = next.cloneRange();
        prefix.selectNodeContents(message);
        prefix.setEnd(next.startContainer, next.startOffset);
        const id = JSON.stringify([message.dataset.msgId, prefix.toString().length, text]);
        if (passage.value?.id === id && passage.value.text === text) return;
        clear();
        range = next.cloneRange();
        // DOM typings describe modern browsers, but the registry is optional at runtime.
        const highlights = (globalThis as { CSS?: { highlights?: typeof CSS.highlights } }).CSS?.highlights;
        if (typeof Highlight !== 'undefined' && highlights) {
            highlight = highlights.get('or3-passage') ?? new Highlight();
            highlight.add(range);
            highlights.set('or3-passage', highlight);
        }
        passage.value = { id, text };
        touch.value = pointerType === 'touch' || (!pointerType && window.matchMedia('(pointer: coarse)').matches);
        locate();
    }
    function pointer(e: PointerEvent) {
        if (!(e.target instanceof Element)) return;
        if (e.target.closest('[data-quote-control]')) return;
        if (root()?.contains(e.target)) {
            inComposer.value = true;
            editing.value = false;
        } else {
            pointerType = e.pointerType;
            clear();
        }
    }
    function focus(e: FocusEvent) {
        if (e.target instanceof Element && root()?.contains(e.target) && !e.target.closest('[data-quote-control]')) {
            inComposer.value = true;
            editing.value = false;
            if (!touch.value || !range || !e.target.closest('.chat-input-editor')) return;
            const scroller = root()?.closest('.chat-container-root')?.querySelector<HTMLElement>('.chat-message-list');
            if (!scroller || touchScroller === scroller || typeof ResizeObserver === 'undefined') return;
            touchScroller = scroller;
            resizeObserver ??= new ResizeObserver(revealOnResize);
            resizeObserver.observe(scroller);
        }
    }
    function key(e: KeyboardEvent) {
        if (e.key === 'Escape') clear();
        if (e.shiftKey) pointerType = 'keyboard';
    }
    watch(editing, () => { if (range) locate(); });
    watch(enabled, active => { if (!active) clear(); });
    onMounted(() => {
        document.addEventListener('selectionchange', read);
        document.addEventListener('pointerdown', pointer, true);
        document.addEventListener('focusin', focus);
        document.addEventListener('keydown', key);
        document.addEventListener('scroll', locate, true);
        window.addEventListener('resize', locate);
    });
    onBeforeUnmount(() => {
        clear();
        document.removeEventListener('selectionchange', read);
        document.removeEventListener('pointerdown', pointer, true);
        document.removeEventListener('focusin', focus);
        document.removeEventListener('keydown', key);
        document.removeEventListener('scroll', locate, true);
        window.removeEventListener('resize', locate);
    });
    return { passage, touch, position, anchor, inComposer, editing, comment, clear, dismiss, restoreRange };
}
