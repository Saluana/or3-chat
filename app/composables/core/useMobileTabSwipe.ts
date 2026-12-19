import { shallowRef, watch, type Ref } from 'vue';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';

const controls = 'input,textarea,select,[role=slider],video,audio,iframe,canvas,[draggable=true],[data-no-tab-swipe]';
const editable = '[contenteditable]:not([contenteditable=false])';
const chatSurface = '.home-mobile-scroll, .chat-message-list';

function ownsGesture(target: Element, pane: HTMLElement) {
    if (target.closest(controls + ',pre,.chat-inner-input-container,.chat-mobile-nav,.chat-container--home-editing,[role=dialog],[role=menu]')) return true;
    const editor = target.closest(editable);
    if (editor && (!editor.matches('.ProseMirror') || editor.contains(document.activeElement))) return true;
    for (let el: Element | null = target; el && el !== pane; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
}

// WebKit can decide to navigate before the first touchmove. Only intercept
// cancelable edge starts on ordinary content. Never trap browser Back.
function guardEdge(event: TouchEvent, target: Element, x: number) {
    if (event.cancelable && Math.min(x, window.innerWidth - x) <= 20 &&
        !target.closest(controls + ',' + editable + ',a,button,label,[role=button]')) {
        event.preventDefault();
    }
}

interface SwipeOptions {
    container: Ref<HTMLElement | null>;
    mobile: () => boolean;
    available: () => boolean;
    tabs: () => readonly WorkspaceTab[];
    active: () => string;
    activate: (id: string) => Promise<boolean>;
}

export function useMobileTabSwipe(options: SwipeOptions) {
    const preview = shallowRef<WorkspaceTab>();
    watch(() => options.mobile() && options.container.value, (container, _, cleanup) => {
        if (!container) return;
        const host = container.parentElement ?? container;
        let cancel: (() => void) | undefined;
        let committing = false;
        let settling = false;
        const stop = () => cancel?.();

        function start(event: TouchEvent) {
            if (committing || settling) return;
            stop();
            const touch = event.touches[0];
            const target = event.target;
            if (!touch || event.touches.length !== 1 || !(target instanceof Element) ||
                (window.visualViewport?.scale ?? 1) > 1 || document.getSelection()?.isCollapsed === false) return;
            const header = target.closest('.workspace-chrome-active-title');
            const pane = header ? host.querySelector<HTMLElement>('.workspace-pane:not([inert])')
                : target.closest<HTMLElement>('.workspace-pane:not([inert])');
            if (!pane || event.defaultPrevented || !options.available()) return;
            const tabs = options.tabs();
            if (tabs.length < 2 && Math.min(touch.clientX, window.innerWidth - touch.clientX) > 20) return;
            if (target.closest('[inert],.chat-container--rebinding') ||
                (!header && ownsGesture(target, pane))) return;
            guardEdge(event, target, touch.clientX);
            if (tabs.length < 2) return;
            const index = tabs.findIndex(tab => tab.id === options.active());
            if (index < 0 || !pane.clientWidth) return;
            track(pane, tabs, index, touch.clientX, touch.clientY, event.timeStamp);
        }

        function track(pane: HTMLElement, tabs: readonly WorkspaceTab[], index: number, startX: number, startY: number, time: number) {
            const from = options.active();
            const width = pane.clientWidth;
            const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const current = pane.querySelector<HTMLElement>('.workspace-pane-cached-view:not([inert])');
            const source = current?.querySelector<HTMLElement>(chatSurface) ?? pane;
            let direction = 0;
            let destination: WorkspaceTab | undefined;
            let neighbor: HTMLElement | null = null;
            let cached: HTMLElement | undefined;
            let prevX = startX;
            let velocity = 0;
            let offset = 0;
            let animations: Animation[] = [];

            function detach() {
                host.removeEventListener('touchmove', move, true);
                host.removeEventListener('touchend', end, true);
                host.removeEventListener('touchcancel', stop, true);
            }

            function reset() {
                if (cancel !== reset) return;
                cancel = undefined;
                settling = committing = false;
                detach();
                for (const animation of animations) animation.cancel();
                if (direction && !reduced) {
                    source.style.removeProperty('translate');
                    neighbor?.style.removeProperty('translate');
                    neighbor?.removeAttribute('data-swipe-reveal');
                    cached?.removeAttribute('data-swipe-preview');
                    preview.value = undefined;
                }
            }

            function move(e: TouchEvent) {
                const point = e.touches[0];
                if (e.touches.length !== 1 || !point || options.active() !== from) return reset();
                const dx = point.clientX - startX;
                const dy = Math.abs(point.clientY - startY);
                if (!direction) {
                    if (Math.max(Math.abs(dx), dy) < 12) return;
                    // Give long presses, text selection and native scrolling priority.
                    if (e.timeStamp - time > 350 || Math.abs(dx) < dy * 1.75 || !e.cancelable ||
                        e.defaultPrevented || document.getSelection()?.isCollapsed === false) return reset();
                    direction = dx < 0 ? 1 : -1;
                    destination = tabs[index + direction];
                    // Reuse an already mounted chat when possible. Never load a
                    // plugin, bind a document or save a draft during a peek.
                    if (destination && !reduced) {
                        if (source !== pane) {
                            cached = Array.from(pane.querySelectorAll<HTMLElement>('.workspace-pane-cached-hidden[data-tab-id]'))
                                .find(el => el.dataset.tabId === destination?.id);
                            neighbor = cached?.querySelector<HTMLElement>(chatSurface) ?? null;
                        }
                        if (neighbor) cached?.setAttribute('data-swipe-preview', '');
                        else {
                            preview.value = destination;
                            neighbor = host.querySelector<HTMLElement>('[data-swipe-placeholder]');
                        }
                    }
                } else if (-direction * dx <= 0 || Math.abs(dx) < dy * 1.5) {
                    // A turn into a scroll or a reversal cancels this gesture entirely.
                    return reset();
                }
                if (e.cancelable) e.preventDefault();
                const elapsed = e.timeStamp - time;
                if (elapsed > 0) velocity = 0.3 * velocity + 0.7 * (point.clientX - prevX) / elapsed;
                prevX = point.clientX;
                time = e.timeStamp;
                if (reduced) return;
                const travel = Math.min(1, Math.max(0, -direction * dx / width));
                offset = -direction * (destination ? travel : 0.075 * travel / (travel + 0.2));
                source.style.translate = offset * 100 + '%';
                if (neighbor) neighbor.style.translate = (offset + direction) * 100 + '%';
            }

            function end(e: TouchEvent) {
                detach();
                if (!direction) return reset();
                const lift = e.changedTouches[0];
                const travel = -direction * ((lift?.clientX ?? prevX) - startX);
                const speed = e.timeStamp - time < 90 ? -direction * velocity : 0;
                const flick = travel >= Math.max(56, width * 0.16) && speed >= 0.75;
                const commit = destination && !e.defaultPrevented && speed > -0.35 &&
                    (!lift || travel >= Math.abs(lift.clientY - startY) * 1.5) &&
                    (travel > width * 0.32 || flick);
                function finish() {
                    if (cancel !== reset) return;
                    const latest = options.tabs();
                    if (!commit || !destination || options.active() !== from || !options.available() ||
                        latest[index]?.id !== from || latest[index + direction]?.id !== destination.id) return reset();
                    committing = true;
                    void options.activate(destination.id).then(opened => {
                        if (!opened || cancel !== reset || !neighbor || !preview.value || !animations.length) {
                            return reset();
                        }
                        // Keep the title in place while a newly bound editor or
                        // app paints its first frame, then reveal the live pane.
                        animations[0]?.cancel();
                        source.style.removeProperty('translate');
                        const fade = neighbor.animate(
                            [{ opacity: 1 }, { opacity: 0 }],
                            { duration: 150, delay: preview.value.resource.kind === 'document' ? 75 : 0, fill: 'both' }
                        );
                        animations.push(fade);
                        neighbor.setAttribute('data-swipe-reveal', '');
                        settling = committing = false;
                        void fade.finished.then(reset, reset);
                    }, reset);
                }
                if (reduced || !offset || typeof source.animate !== 'function') return finish();
                settling = Boolean(commit);
                const to = commit ? -direction : 0;
                const settle = (el: HTMLElement, shift: number) => el.animate([
                    { translate: (offset + shift) * 100 + '%' },
                    { translate: (to + shift) * 100 + '%' },
                ], { duration: Math.max(105, 220 * Math.abs(to - offset) ** 0.5), easing: 'cubic-bezier(.2,.8,.25,1)', fill: 'forwards' });
                animations = [settle(source, 0)];
                if (neighbor) animations.push(settle(neighbor, direction));
                void Promise.all(animations.map(a => a.finished)).then(finish, reset);
            }

            cancel = reset;
            host.addEventListener('touchmove', move, { passive: false, capture: true });
            host.addEventListener('touchend', end, true);
            host.addEventListener('touchcancel', stop, true);
        }

        const unwatch = watch([options.active, options.available], () => { if (!committing) stop(); });
        host.addEventListener('touchstart', start, { passive: false, capture: true });
        window.addEventListener('resize', stop);
        document.addEventListener('visibilitychange', stop);
        cleanup(() => {
            stop();
            unwatch();
            host.removeEventListener('touchstart', start, true);
            window.removeEventListener('resize', stop);
            document.removeEventListener('visibilitychange', stop);
        });
    }, { immediate: true });
    return preview;
}
