/**
 * WebKit on iOS/iPadOS dispatches an extra `pointerdown` aimed at <html> with
 * no position (clientX/Y = -1) when a mouse-type pointer taps the page: iPhone
 * Mirroring, or an iPad with a trackpad or mouse. Reka's dismissable layers
 * read it as a press outside the open modal/popover and close it, so tapping
 * a field inside a dialog dismissed the dialog. A real press always has a
 * position and lands on a real element (the overlay covers the viewport), so
 * this drops only the positionless event before document listeners see it.
 */
export default defineNuxtPlugin(() => {
    function dropPositionlessPress(event: PointerEvent) {
        if (event.target === document.documentElement && event.clientX === -1 && event.clientY === -1) {
            event.stopImmediatePropagation();
        }
    }
    window.addEventListener('pointerdown', dropPositionlessPress, true);
    import.meta.hot?.dispose(() => window.removeEventListener('pointerdown', dropPositionlessPress, true));
});
