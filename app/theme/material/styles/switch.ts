/**
 * M3 switch: a 52×32 track with a 2px outline when off; the handle grows from
 * 16px (off) to 24px (on) and 28px while pressed. Size variants adjust label type only.
 */
export function m3SwitchRecipe() {
    const track = {
        base: 'w-[52px] h-8',
        container: 'h-8',
        thumb: 'data-[state=unchecked]:size-4 data-[state=unchecked]:translate-x-[6px] data-[state=checked]:size-6 data-[state=checked]:translate-x-[22px]',
    };
    return {
        slots: {
            root: 'relative flex items-start max-md:min-h-[48px] max-md:items-center',
            base: [
                'm3-switch relative inline-flex items-center shrink-0 rounded-full border-2 cursor-pointer',
                'data-[state=unchecked]:bg-[var(--md-sys-color-surface-container-highest)] data-[state=unchecked]:border-[color:var(--md-sys-color-outline)]',
                'data-[state=checked]:bg-[var(--md-sys-color-primary)] data-[state=checked]:border-[color:var(--md-sys-color-primary)]',
                'focus-visible:outline-[length:3px] focus-visible:outline-[color:var(--md-sys-color-secondary)] focus-visible:outline-offset-2',
                'disabled:opacity-38',
                'transition-[background-color,border-color] duration-[var(--md-sys-motion-duration-short4)] ease-[var(--md-sys-motion-easing-standard)]',
            ],
            container: 'flex items-center',
            thumb: [
                'group pointer-events-none rounded-full ring-0 shadow-none flex items-center justify-center',
                'data-[state=unchecked]:bg-[var(--md-sys-color-outline)] data-[state=checked]:bg-[var(--md-sys-color-on-primary)]',
                'transition-[translate,width,height,background-color] duration-[var(--md-sys-motion-duration-medium1)] ease-[var(--md-sys-motion-easing-emphasized)]',
            ],
            icon: [
                'absolute shrink-0 size-4 opacity-0 group-data-[state=checked]:text-[var(--md-sys-color-on-primary-container)] group-data-[state=unchecked]:text-[var(--md-sys-color-surface-container-highest)]',
                'transition-[color,opacity] duration-[var(--md-sys-motion-duration-short4)] ease-[var(--md-sys-motion-easing-standard)]',
            ],
            wrapper: 'ms-3',
            label: 'block font-normal text-[var(--md-sys-color-on-surface)]',
            description: 'text-[var(--md-sys-color-on-surface-variant)]',
        },
        variants: {
            size: {
                xs: { ...track, wrapper: 'text-xs' },
                sm: { ...track, wrapper: 'text-sm' },
                md: { ...track, wrapper: 'text-sm' },
                lg: track,
                xl: track,
            },
        },
    };
}
