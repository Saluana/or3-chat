import { computed, shallowRef, type HTMLAttributes } from 'vue';
import { useDialogViewport, type DialogLayout } from './useDialogViewport';
import type { ModalProps } from '@nuxt/ui';
import { createSharedComposable, useEventListener } from '@vueuse/core';

function revealFocus(element: Element | null | undefined) {
    if (element && typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
}

// One scoped listener for all hosts. Safari clicks blur buttons before autofocus.
const useDialogOpener = createSharedComposable(() => {
    const pointerOpener = shallowRef<{ element: HTMLElement; at: number } | null>(null);
    const target = () => import.meta.client ? document : undefined;
    useEventListener(target, 'pointerdown', (event: PointerEvent) => {
        const element = event.target instanceof Element
            ? event.target.closest<HTMLElement>('button, a[href], input, [role="button"], [role="option"]') : null;
        pointerOpener.value = element ? { element, at: Date.now() } : null;
    }, { capture: true });
    useEventListener(target, 'keydown', () => { pointerOpener.value = null; }, { capture: true });
    return pointerOpener;
});

/** Controlled dialogs have no DialogTrigger for Reka to restore focus to. */
type DialogContent = NonNullable<ModalProps['content']> & HTMLAttributes & { 'data-compact-viewport'?: string; 'data-mobile-fullscreen'?: string };

export function useDialogFocus(
    options: () => DialogContent | undefined = () => undefined,
    layout: () => DialogLayout = () => 'center',
    { keepPhoneHeight = false }: { keepPhoneHeight?: boolean } = {}
) {
    const viewport = useDialogViewport(layout, keepPhoneHeight);
    const pointerOpener = useDialogOpener();
    let opener: HTMLElement | null = null;
    let openedByPointer = false;
    const usable = (element: HTMLElement | null): element is HTMLElement => Boolean(
        element?.isConnected && element !== document.body &&
        !element.closest('[inert], [aria-hidden="true"]') &&
        // Chromium can return client rects for unfocusable collapsed content.
        !element.closest('details:not([open]) > :not(summary)') &&
        !element.matches(':disabled') && element.getClientRects().length
    );

    return computed<DialogContent>(() => ({
        ...options(),
        ...viewport.value,
        // Non-center layouts fill phone screens; main.css drops their backdrop there.
        'data-mobile-fullscreen': layout() === 'center' ? undefined : '',
        style: [options()?.style, viewport.value.style],
        onOpenAutoFocus(event: Event) {
            const pointer = pointerOpener.value;
            openedByPointer = Boolean(pointer?.element.isConnected && Date.now() - pointer.at < 2000);
            opener = openedByPointer
                ? pointer!.element
                : document.activeElement instanceof HTMLElement ? document.activeElement : null;
            options()?.onOpenAutoFocus?.(event);
        },
        onKeydown(event: KeyboardEvent) {
            options()?.onKeydown?.(event);
            if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.defaultPrevented) {
                // Reka may have handled an edge before this handler runs.
                revealFocus(document.activeElement);
                return;
            }
            const dialog = event.currentTarget as HTMLElement;
            // Safari can skip buttons in its native Tab order. Advance through
            // the dialog's actual controls so focus cannot fall into browser chrome.
            const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
                'button, summary, a[href], input:not([type="hidden"]), select, textarea, [contenteditable="true"], [tabindex]'
            )).filter(element => usable(element) && element.tabIndex >= 0);
            if (!controls.length) return;
            const index = controls.indexOf(document.activeElement as HTMLElement);
            const current = index < 0 && event.shiftKey ? 0 : index;
            const next = (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
            event.preventDefault();
            event.stopImmediatePropagation();
            controls[next]?.focus({ preventScroll: true });
            revealFocus(controls[next]);
        },
        onCloseAutoFocus(event: Event) {
            options()?.onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            event.preventDefault();
            const target = opener;
            // A mouse/touch opener shouldn't light up its focus ring (or tooltip) on return.
            const restoreOptions = {
                preventScroll: true,
                ...(openedByPointer && { focusVisible: false }),
            } as FocusOptions;
            opener = null;
            openedByPointer = false;
            // Reka removes the outgoing focus scope and aria-hidden siblings
            // after this event. Restore only once that cleanup has completed.
            requestAnimationFrame(() => {
                // An action can close this dialog while opening another. Leave the
                // new dialog's focus alone instead of racing its autofocus.
                const active = document.activeElement as HTMLElement | null;
                const activeDialog = usable(active) ? active.closest('[role="dialog"][data-state="open"]') : null;
                if (activeDialog && !activeDialog.contains(target)) return;
                // The dialog's action already moved focus into a text field
                // (e.g. a newly created document); don't pull it back.
                if (usable(active) && (active.isContentEditable || active.matches('input, textarea'))) return;
                if (usable(target)) {
                    target.focus(restoreOptions);
                    revealFocus(target);
                    return;
                }
                // The original control may have vanished or become inert on resize.
                const candidates = Array.from(document.querySelectorAll<HTMLElement>(
                    '[role="dialog"][data-state="open"] button, button[aria-label="Open sidebar"], [role="textbox"][aria-label="Message input"]'
                )).filter(usable);
                const fallback = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
                    ? candidates.find(el => el.matches('button')) ?? candidates[0]
                    : candidates[0];
                fallback?.focus(restoreOptions);
                revealFocus(fallback);
            });
        },
    }));
}
