import { disclosureMotionDuration } from '~/utils/motion';

function reserved(target: Element, drawer: HTMLElement) {
    const control = target.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=slider],video,audio,iframe,canvas,[draggable=true],[data-no-tab-swipe],[role=menu],[role=dialog],#mobile-bottom-nav'
    );
    if (control && control !== drawer) return true;
    for (let el: Element | null = target; el && el !== drawer; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
}

// Bind only while the full-width mobile drawer is open. The existing drawer
// transition takes over from the last finger position on release or cancel.
export function bindDrawerSwipe(drawer: HTMLElement, close: () => void) {
    let cancel: (() => void) | undefined;
    const stop = () => cancel?.();

    function start(event: TouchEvent) {
        stop();
        const first = event.touches[0];
        const target = event.target;
        if (!first || event.touches.length !== 1 || event.defaultPrevented ||
            !(target instanceof Element) || (window.visualViewport?.scale ?? 1) > 1 ||
            document.getSelection()?.isCollapsed === false) return;
        const { width, right } = drawer.getBoundingClientRect();
        // Measure in screen pixels, including shell zoom. Ignore a moving drawer.
        if (!width || Math.abs(right - window.innerWidth) > 1 ||
            right - first.clientX > Math.min(72, Math.max(48, width * 0.16)) ||
            reserved(target, drawer)) return;

        const { clientX: x, clientY: y, identifier } = first;
        const animate = disclosureMotionDuration() > 0;
        let dragging = false;
        let lastX = x;
        let time = event.timeStamp;
        let velocity = 0;

        function reset() {
            cancel = undefined;
            drawer.removeEventListener('touchmove', move, true);
            drawer.removeEventListener('touchend', end, true);
            drawer.removeEventListener('touchcancel', stop, true);
            if (dragging && animate) {
                drawer.style.removeProperty('transition-property');
                drawer.style.removeProperty('translate');
            }
        }

        function move(e: TouchEvent) {
            const point = e.touches[0];
            if (!point || point.identifier !== identifier || e.touches.length !== 1 ||
                !e.cancelable || e.defaultPrevented) return reset();
            const dx = x - point.clientX;
            const dy = Math.abs(y - point.clientY);
            if (!dragging && Math.max(Math.abs(dx), dy) < 10) return;
            if (dx <= 0 || dx < dy * (dragging ? 1.5 : 1.8) ||
                (!dragging && (e.timeStamp - time > 350 || document.getSelection()?.isCollapsed === false))) return reset();
            e.preventDefault();
            if (!dragging && animate) drawer.style.transitionProperty = 'none';
            dragging = true;
            const elapsed = e.timeStamp - time;
            if (elapsed > 0) velocity = 0.3 * velocity + 0.7 * (lastX - point.clientX) / elapsed;
            time = e.timeStamp;
            lastX = point.clientX;
            if (animate) drawer.style.translate = -100 * Math.min(1, dx / width) + '%';
        }

        function end(e: TouchEvent) {
            const lift = e.changedTouches[0];
            reset();
            if (!dragging || !lift || lift.identifier !== identifier || e.touches.length || e.defaultPrevented) return;
            if (e.cancelable) e.preventDefault();
            const travel = x - lift.clientX;
            const speed = e.timeStamp - time < 90 ? velocity : 0;
            const flick = travel >= Math.max(56, width * 0.16) && speed >= 0.75;
            if (travel >= Math.abs(y - lift.clientY) * 1.5 && speed > -0.35 &&
                (travel > width * 0.32 || flick)) close();
        }

        cancel = reset;
        drawer.addEventListener('touchmove', move, { capture: true, passive: false });
        drawer.addEventListener('touchend', end, { capture: true, passive: false });
        drawer.addEventListener('touchcancel', stop, true);
    }

    // Keep the first move cancelable in WebKit. A start alone never consumes a tap.
    drawer.addEventListener('touchstart', start, { capture: true, passive: false });
    window.addEventListener('resize', stop);
    document.addEventListener('visibilitychange', stop);
    return () => {
        stop();
        drawer.removeEventListener('touchstart', start, true);
        window.removeEventListener('resize', stop);
        document.removeEventListener('visibilitychange', stop);
    };
}
