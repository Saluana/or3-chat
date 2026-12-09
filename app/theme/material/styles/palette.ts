import { selectorStyles } from '../../_shared/selector-styles';

/** Command palette as an M3 search view: extra-large corners, scrim, pill rows. */
const paletteActionButton = {
    color: 'neutral' as const,
    variant: 'ghost' as const,
    size: 'sm' as const,
    ui: {
        base: 'rounded-full border-0 text-[color:var(--md-sys-color-primary)] hover:bg-[color-mix(in_srgb,var(--md-sys-color-primary)_8%,transparent)] active:bg-[color-mix(in_srgb,var(--md-sys-color-primary)_10%,transparent)]',
    },
};

export const paletteOverrides = {
    'modal#modal.command-palette': {
        class: 'sm:rounded-[var(--md-sys-shape-corner-extra-large)] bg-[var(--md-sys-color-surface-container-high)] shadow-[var(--md-sys-elevation-level3)] ring-0',
        ui: {
            overlay: 'bg-[var(--md-sys-color-scrim)]/32',
        },
    },
    'command-palette#command-palette.shell': {
        class: 'sm:rounded-[var(--md-sys-shape-corner-extra-large)] bg-[var(--md-sys-color-surface-container-high)]',
    },
    'button#command-palette.primary-action': {
        color: 'primary' as const,
        variant: 'solid' as const,
        size: 'sm' as const,
        ui: { base: 'rounded-full border-0' },
    },
    'button#command-palette.secondary-action': paletteActionButton,
};

export const paletteCssSelectors = selectorStyles({
    '.or3-palette-option': {
        borderRadius: 'var(--md-sys-shape-corner-full)',
    },
});
