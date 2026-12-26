import { standalonePhoneHeight } from '~/utils/standalone-phone-height';
import { computed, onMounted, onScopeDispose, shallowRef, type CSSProperties } from 'vue';
import { createSharedComposable, useEventListener } from '@vueuse/core';

export type DialogLayout = 'center' | 'workspace' | 'fullscreen' | 'palette';

// Teleported dialogs live outside the application frame. Safari changes the
// visual viewport when its keyboard opens without changing 100dvh.
export const useVisibleDialogFrame = createSharedComposable(() => {
    const frame = shallowRef<{ height: number; top: number; width: number; layoutHeight: number } | null>(null);
    let pending: number | undefined;
    const update = () => {
        pending = undefined;
        const viewport = window.visualViewport;
        if (!viewport) return;
        frame.value = Math.abs(viewport.scale - 1) > 0.01 ||
            (Math.abs(viewport.height - innerHeight) < 1 && Math.abs(viewport.offsetTop) < 1)
            ? null : { height: viewport.height, top: viewport.offsetTop, width: innerWidth, layoutHeight: innerHeight };
    };
    const queue = () => {
        if (pending === undefined) pending = requestAnimationFrame(update);
    };
    useEventListener(() => import.meta.client ? window.visualViewport : undefined, ['resize', 'scroll'], queue, { passive: true });
    useEventListener(() => import.meta.client ? window : undefined, 'resize', queue, { passive: true });
    onMounted(queue);
    onScopeDispose(() => { if (pending !== undefined) cancelAnimationFrame(pending); });
    return frame;
});

export function useDialogViewport(layout: () => DialogLayout, keepPhoneHeight = false) {
    const frame = useVisibleDialogFrame();
    // Teleported palettes cannot inherit the shell's corrected height.
    const phoneHeight = shallowRef<number>();
    const updatePhoneHeight = () => {
        if (innerWidth >= 640 ||
            !(window.matchMedia('(display-mode: standalone)').matches ||
                (navigator as Navigator & { standalone?: boolean }).standalone)) {
            phoneHeight.value = undefined;
            return;
        }
        const height = Math.max(innerHeight, window.visualViewport?.height ?? 0);
        phoneHeight.value = standalonePhoneHeight(height);
    };
    if (layout() === 'palette') {
        onMounted(updatePhoneHeight);
        useEventListener(() => import.meta.client ? window : undefined, 'resize', updatePhoneHeight);
    }
    return computed(() => {
        const visible = frame.value;
        const surface = phoneHeight.value
            ? { height: `calc(${phoneHeight.value}px / var(--app-ui-zoom, 1))` }
            : undefined;
        if (!visible) return { style: surface, 'data-compact-viewport': undefined };
        const kind = layout();
        const fullscreen = kind === 'fullscreen' ||
            ((kind === 'workspace' || kind === 'palette') && visible.width < 640);
        const available = Math.max(1, visible.height - (fullscreen ? 0 : 32));
        // VisualViewport reports screen pixels, while teleported dialogs
        // inherit the shell's CSS zoom. Convert to their local CSS units.
        const localPixels = (value: number) => `calc(${value}px / var(--app-ui-zoom, 1)) !important`;
        if (fullscreen && kind === 'palette') {
            // Keep the phone palette at full height: the keyboard covers the
            // bottom of its results instead of shrinking and compacting it.
            const inset = Math.max(0, (phoneHeight.value ?? visible.layoutHeight) - visible.top - visible.height);
            return {
                style: {
                    ...surface,
                    top: localPixels(visible.top),
                    translate: 'var(--tw-translate-x, 0) 0 !important',
                    '--dialog-keyboard-inset': `calc(${inset}px / var(--app-ui-zoom, 1))`,
                } as CSSProperties,
                'data-compact-viewport': undefined,
            };
        }
        if (keepPhoneHeight && fullscreen && visible.width < (kind === 'fullscreen' ? 768 : 640)) {
            // Keep the surface full size but bring its interactive contents
            // above the keyboard. The surface follows visual viewport panning,
            // so the inset is the difference in heights, not the page offset.
            const inset = Math.max(0, visible.layoutHeight - visible.height);
            return {
                style: {
                    top: localPixels(visible.top),
                    height: localPixels(visible.layoutHeight),
                    maxHeight: localPixels(visible.layoutHeight),
                    translate: 'var(--tw-translate-x, 0) 0 !important',
                    paddingBottom: inset ? localPixels(inset) : undefined,
                    '--dialog-safe-area-bottom': inset ? '0px' : undefined,
                } as CSSProperties,
                'data-compact-viewport': undefined,
            };
        }
        const style: CSSProperties = {
            top: localPixels(fullscreen ? visible.top : kind === 'palette' ? visible.top + 16 : visible.top + visible.height / 2),
            maxHeight: localPixels(available),
        };
        if (fullscreen || kind === 'workspace' || kind === 'palette') {
            style.height = localPixels(fullscreen ? available : Math.min(kind === 'palette' ? 680 : 800, available));
        }
        if (fullscreen || kind === 'palette') style.translate = 'var(--tw-translate-x, 0) 0 !important';
        return { style, 'data-compact-viewport': visible.height <= 240 ? 'tiny' : visible.height <= 500 ? 'short' : undefined };
    });
}
