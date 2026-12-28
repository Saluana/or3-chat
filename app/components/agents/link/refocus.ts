import { nextTick } from 'vue';

/**
 * The pressed button went away or was off for a moment, so the keyboard goes to what took its place.
 * Someone who has moved on to anything else keeps it there.
 */
export async function refocus(root: HTMLElement | undefined, selector: string) {
    await nextTick();
    const active = document.activeElement;
    // The page itself, or a dialog that caught what was dropped, holds the whole of `root`.
    if (!root || (active && !active.contains(root))) return;
    root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
}
