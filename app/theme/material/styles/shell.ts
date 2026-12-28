import { shellButtons } from '../../_shared/shell-recipes';

const shellChromeButton = {
    variant: 'ghost' as const,
    color: 'neutral' as const,
    size: 'sm' as const,
    class:
        'theme-btn workspace-chrome-action rounded-full! border-0! shadow-none! bg-transparent! hover:bg-[var(--m3-state-hover)]! active:bg-[var(--m3-state-pressed)]!',
    ui: { base: 'theme-btn' },
};

export const shellOverrides = {
    ...shellButtons(),
    'button#shell.tab-new': shellChromeButton,
    'button#shell.tab-overflow': {
        ...shellChromeButton,
        class: `${shellChromeButton.class} gap-1`,
    },
    'button#shell.tab-close': {
        variant: 'ghost' as const,
        color: 'neutral' as const,
        size: 'sm' as const,
        class: 'theme-btn rounded-full! border-0 shadow-none',
        ui: { base: 'theme-btn' },
    },
    'input#shell.tab-switcher-search': {
        variant: 'soft' as const,
        color: 'neutral' as const,
        size: 'lg' as const,
        class: 'w-full',
        // M3 search bar: full corners on surface-container-high.
        ui: {
            root: 'w-full',
            base: 'w-full h-14 rounded-full! border-0! ring-0! bg-[var(--md-sys-color-surface-container-high)]! focus:ring-0!',
        },
    },
    'button#shell.tab-switcher-new': {
        variant: 'outline' as const,
        color: 'neutral' as const,
        size: 'lg' as const,
        class: 'theme-btn border border-[color:var(--md-sys-color-outline)]',
        ui: { base: 'theme-btn' },
    },
};
