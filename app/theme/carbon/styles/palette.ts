// Command palette: a Carbon modal surface. Anatomy that has no identifier
// (query row, filters, options, key hints) is styled in styles.css.
export const paletteOverrides = {
    'button#command-palette.primary-action': {
        color: 'primary' as const,
        variant: 'solid' as const,
        size: 'sm' as const,
    },
    'button#command-palette.secondary-action': {
        color: 'neutral' as const,
        variant: 'ghost' as const,
        size: 'sm' as const,
    },
};
