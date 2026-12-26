import { readToolCardTheme } from '~/utils/chat/tool-card-theme';
import { sameConfigValue } from '~/theme/_shared/theme-core';

const uiNames = [
    'bg', 'bg-muted', 'bg-elevated', 'bg-accented', 'text', 'text-muted',
    'text-dimmed', 'text-highlighted', 'text-inverted', 'border', 'primary',
    'error', 'success', 'warning',
];

function readRootTheme() {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    // Tool cards inherit body-level theme tokens as well as root variables.
    const body = document.body as HTMLElement | null;
    const card = body ? readToolCardTheme(body) : readToolCardTheme(root, style);
    Object.freeze(card.tokens);
    const ui: Record<string, string> = {};
    for (const suffix of uiNames) {
        const name = '--ui-' + suffix;
        const value = style.getPropertyValue(name).trim();
        if (value) ui[name] = value;
    }
    return {
        card: Object.freeze(card), ui: Object.freeze(ui),
        color: style.color, scheme: style.colorScheme,
    };
}

export type RootThemeSnapshot = ReturnType<typeof readRootTheme>;
type Listener = (snapshot: RootThemeSnapshot) => void;
const listeners = new Set<Listener>();
let observer: MutationObserver | undefined;
let snapshot: RootThemeSnapshot | undefined;
let frame: number | undefined;

function refresh() {
    frame = undefined;
    const next = readRootTheme();
    if (snapshot && sameConfigValue(snapshot.card, next.card)) next.card = snapshot.card;
    if (sameConfigValue(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener(next);
}

export function observeRootTheme(listener: Listener, immediate = true) {
    if (!observer) {
        observer = new MutationObserver(() => {
            frame ??= requestAnimationFrame(refresh);
        });
        const options = {
            attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode', 'data-theme-mode'],
        };
        observer.observe(document.documentElement, options);
        const body = document.body as HTMLElement | null;
        if (body) observer.observe(body, options);
    }
    snapshot ??= readRootTheme();
    const notify: Listener = (value) => listener(value);
    listeners.add(notify);
    if (immediate) notify(snapshot);
    return () => {
        if (!listeners.delete(notify) || listeners.size) return;
        observer?.disconnect();
        if (frame !== undefined) cancelAnimationFrame(frame);
        observer = snapshot = frame = undefined;
    };
}
