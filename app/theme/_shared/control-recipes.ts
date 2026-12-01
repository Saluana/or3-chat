// Each theme owns a fresh recipe because compilation freezes the theme definition.
export function switchRecipe(root: string, thumbShadow: string) {
    return {
        slots: {
            root,
            base: [
                'inline-flex items-center shrink-0 rounded-full border-2 border-transparent focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)] data-[state=unchecked]:bg-accented',
                'transition-[background] duration-[var(--app-motion-duration-medium,200ms)] ease-[var(--app-motion-easing-standard,ease)]',
            ],
            container: 'flex items-center',
            thumb: `group pointer-events-none rounded-full bg-default ${thumbShadow} ring-0 transition-transform duration-[var(--app-motion-duration-medium,200ms)] ease-[var(--app-motion-easing-standard,ease)] data-[state=unchecked]:translate-x-0 data-[state=unchecked]:rtl:-translate-x-0 flex items-center justify-center`,
            icon: [
                'absolute shrink-0 group-data-[state=unchecked]:text-dimmed opacity-0 size-10/12',
                'transition-[color,opacity] duration-[var(--app-motion-duration-medium,200ms)] ease-[var(--app-motion-easing-standard,ease)]',
            ],
            wrapper: 'ms-2',
            label: 'block font-medium text-default',
            description: 'text-muted',
        },
        variants: {
            size: {
                xs: {
                    base: 'w-7',
                    container: 'h-4',
                    thumb: 'size-3 data-[state=checked]:translate-x-3 data-[state=checked]:rtl:-translate-x-3',
                    wrapper: 'text-xs',
                },
                sm: {
                    base: 'w-8',
                    container: 'h-4',
                    thumb: 'size-3.5 data-[state=checked]:translate-x-3.5 data-[state=checked]:rtl:-translate-x-3.5',
                    wrapper: 'text-xs',
                },
                md: {
                    base: 'w-9',
                    container: 'h-5',
                    thumb: 'size-4 data-[state=checked]:translate-x-4 data-[state=checked]:rtl:-translate-x-4',
                    wrapper: 'text-sm',
                },
            },
        },
    };
}
