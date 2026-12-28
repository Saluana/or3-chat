import { switchRecipe } from './control-recipes';

export function roundedFieldOverrides() {
    return {
        input: {
            ui: {
                root: '',
                variants: {
                    variant: {
                        outline:
                            'text-highlighted bg-default ring-0 border-[color:var(--md-border-color)] focus-visible:ring-1 focus-visible:ring-[color:var(--md-on-surface)]/20',
                    },
                    size: {
                        sm: { base: 'h-[32px] text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!' },
                        md: { base: 'h-[36px] text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!' },
                        lg: { base: 'h-[44px] text-[16px]!' },
                    },
                },
            },
        },
        selectmenu: {
            ui: {
                base: 'text-[14px] leading-[20px] max-md:min-h-[40px]! max-md:text-[16px]!',
                value: 'text-[14px] max-md:text-[16px]!',
                placeholder: 'text-[14px] max-md:text-[16px]!',
                label: 'text-[14px] max-md:text-[16px]!',
                item: 'text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!',
                itemLabel: 'text-[14px] max-md:text-[16px]!',
                content: 'text-[14px] max-md:text-[16px]!',
            },
        },
    };
}

// Return fresh objects for each theme. The compiler freezes a loaded definition.
export function roundedControls() {
    // Every text field family shares one horizontal inset (12px); the leading and
    // trailing icon slots move with it so icons and text keep the same edges.
    const fieldInset = { base: 'px-3', leading: 'ps-3', trailing: 'pe-3' };
    const fieldSizes = { sm: fieldInset, md: fieldInset };

    return {
        tree: {
            slots: {
                root: '',
                item: 'border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))] mb-2 bg-[var(--md-surface-hover)] text-[var(--md-on-surface)]',
                link: 'h-[var(--app-control-height-medium,36px)] text-[14px]! hover:bg-[var(--md-surface-active)] max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
        fields: {
            button: {
                slots: {
                    base: [
                        'transition-[color,background-color,border-color,box-shadow,transform,scale] duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)]',
                        'cursor-pointer text-start rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
                        // Press feedback; `scale` composes with any positioning transform.
                        'motion-safe:active:not-disabled:not-aria-disabled:scale-[0.98]',
                    ],
                    label: 'truncate',
                    leadingIcon: 'shrink-0',
                    leadingAvatar: 'shrink-0',
                    leadingAvatarSize: '',
                    trailingIcon: 'shrink-0',
                },
                variants: {
                    variant: {
                        light: 'theme-btn flex items-center justify-center bg-[var(--md-surface)] border-0 hover:bg-[var(--md-surface-hover)]',
                        subtle: 'border-none! shadow-none! bg-transparent! ring-0!',
                        basic: 'border-0 shadow-none! hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] text-[var(--md-on-surface)]',
                        popover:
                            'flex items-center! hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] justify-start! border-0',
                        ghost: 'font-base border-0',
                        outline:
                            'border-[length:var(--md-border-width)] border-[color:rgba(0,0,0,0.15)] dark:border-[color:rgba(255,255,255,0.15)] ring-0! hover:bg-[var(--md-surface-hover)]! active:bg-[var(--md-surface-active)]!',
                    },
                    color: {
                        primary: 'text-[color:var(--md-on-primary)]',
                        'inverse-primary':
                            'bg-[var(--md-inverse-primary)] hover:bg-[var(--md-inverse-primary)]/80',
                        'on-surface':
                            'bg-[var(--md-surface)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)]',
                        error: 'text-[var(--md-on-error)] hover:bg-[var(--md-error-hover)] active:bg-[var(--md-error-active)]',
                    },
                    size: {
                        xs: { base: 'h-[24px] px-[8px]! text-[12px] max-md:min-h-[40px]! max-md:px-[14px]! max-md:text-[16px]!' },
                        sm: {
                            base: 'h-[var(--app-control-height-small,32px)] px-[12px]! text-[14px] max-md:min-h-[40px]! max-md:px-[14px]! max-md:text-[16px]!',
                            leadingIcon: 'shrink-0 h-4 w-4',
                            trailingIcon: 'shrink-0 h-4 w-4',
                        },
                        md: { base: 'h-[var(--app-control-height-medium,36px)] px-[14px]! text-[14px] max-md:min-h-[40px]! max-md:px-[16px]! max-md:text-[16px]!' },
                        lg: { base: 'h-[var(--app-control-height-large,44px)] px-[20px]! text-[16px]' },
                        'sb-square': {
                            base: 'h-[var(--app-control-height-medium,36px)] w-[var(--app-control-height-medium,36px)] text-[18px] max-md:min-h-[40px]! max-md:min-w-[40px]!',
                            trailingIcon: 'shrink-0 h-5 w-5',
                            leadingIcon: 'shrink-0 h-5 w-5',
                        },
                        'sb-base': {
                            base: 'bg-transparent hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0! shadow-none! text-[var(--md-on-surface)] h-[var(--app-control-height-medium,36px)] max-md:min-h-[40px]! max-md:text-[16px]!',
                            trailingIcon: 'shrink-0 h-5 w-5',
                            leadingIcon: 'shrink-0 h-5 w-5',
                        },
                    },
                    square: {
                        true: 'px-0! aspect-square! justify-center text-center',
                        false: '',
                    },
                    fieldGroup: {
                        horizontal:
                            'first:rounded-l-[var(--md-border-radius-small,var(--md-border-radius))]! first:rounded-r-none! rounded-none! last:rounded-l-none! last:rounded-r-[var(--md-border-radius-small,var(--md-border-radius))]!',
                        vertical:
                            'first:rounded-t-[var(--md-border-radius-small,var(--md-border-radius))]! first:rounded-b-none! rounded-none! last:rounded-t-none! last:rounded-b-[var(--md-border-radius-small,var(--md-border-radius))]!',
                    },
                },
            },
            input: {
                slots: {
                    base: 'border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.15)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-transparent hover:border-[rgba(0,0,0,0.25)] ring-0! focus:outline-none! focus-visible:outline-none! focus:ring-0 focus:border-[rgba(0,0,0,0.3)] dark:border-[rgba(255,255,255,0.15)] dark:hover:border-[rgba(255,255,255,0.25)] dark:focus:border-[rgba(255,255,255,0.3)] dark:bg-transparent max-lg:text-[16px]!',
                },
                variants: {
                    leading: { true: 'ps-10!' },
                    trailing: { true: 'pe-10!' },
                    size: {
                        sm: { base: 'h-[var(--app-control-height-small,32px)] px-3! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-3', trailing: 'pe-3' },
                        md: { base: 'h-[var(--app-control-height-medium,36px)] px-3! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-3', trailing: 'pe-3' },
                    },
                },
            },
            select: {
                slots: {
                    base: 'min-h-[var(--app-control-height-medium,36px)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.15)] bg-transparent text-[var(--md-on-surface)] ring-0! focus:outline-none! focus-visible:outline-none! hover:border-[rgba(0,0,0,0.25)] focus:ring-1 focus:ring-[var(--md-primary)] dark:border-[rgba(255,255,255,0.15)] dark:hover:border-[rgba(255,255,255,0.25)] max-lg:text-[16px]! max-md:min-h-[40px]!',
                    content: 'rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.08)] bg-[var(--md-surface)] text-[var(--md-on-surface)] ring-0! shadow-[var(--app-elevation-medium,0_2px_8px_rgba(0,0,0,0.08))] dark:border-[rgba(255,255,255,0.08)]',
                    item: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))] data-highlighted:before:bg-[var(--md-surface-hover)] max-md:min-h-[40px]! max-md:text-[16px]!',
                },
                variants: { size: fieldSizes },
            },
            tabs: {
                slots: {
                    trigger: 'text-[var(--md-on-surface-variant)] data-[state=active]:text-[var(--md-on-surface)] max-md:min-h-[40px]! max-md:text-[16px]!',
                },
                variants: {
                    variant: {
                        pill: {
                            list: 'rounded-[var(--md-border-radius)] bg-[var(--md-surface-container-low)]',
                            indicator: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))] shadow-sm',
                            trigger: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
                        },
                        link: {
                            list: 'rounded-none bg-transparent',
                            indicator: 'rounded-full shadow-none',
                            trigger: 'rounded-none',
                        },
                    },
                },
            },
            card: {
                slots: {
                    root: 'rounded-[var(--md-border-radius-large,var(--md-border-radius))] border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.08)] bg-[var(--md-surface-container-low)] ring-0! shadow-[var(--app-elevation-low,0_1px_3px_rgba(0,0,0,0.05))] dark:border-[rgba(255,255,255,0.08)]',
                },
            },
            formField: {
                slots: {
                    base: 'flex flex-col',
                    label: 'text-[14px] leading-5 font-medium text-[var(--md-on-surface)] -mb-1 px-0 max-md:text-[16px]!',
                    help: 'mt-1 text-[12px] leading-4 text-[var(--md-on-surface-variant)] px-0! max-md:text-[13px]!',
                },
            },
            fieldGroup: {
                base: 'relative',
                variants: {
                    orientation: {
                        horizontal: 'inline-flex -space-x-px',
                        vertical: 'flex flex-col -space-y-px',
                    },
                },
            },
            toast: {
                slots: {
                    root: 'border-0 rounded-[var(--md-border-radius-large,var(--md-border-radius))] shadow-lg',
                    close: 'inline-flex items-center justify-center leading-none h-[var(--app-control-height-small,32px)] w-[var(--app-control-height-small,32px)] p-0 rounded-full max-md:min-h-[40px]! max-md:min-w-[40px]!',
                },
            },
        },
        inputs: {
            switch: switchRecipe(
                'relative flex items-start max-md:min-h-[40px] max-md:items-center',
                'shadow-[var(--app-elevation-low,0_1px_3px_rgba(0,0,0,0.05))]'
            ),
            textarea: {
                slots: {
                    base: 'border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.15)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-transparent ring-0! focus:outline-none! focus-visible:outline-none! focus:ring-0 focus:border-[rgba(0,0,0,0.3)] dark:border-[rgba(255,255,255,0.15)] dark:focus:border-[rgba(255,255,255,0.3)] dark:bg-transparent max-lg:text-[16px]!',
                },
                variants: { size: { sm: { base: 'px-3 py-2' }, md: { base: 'px-3 py-2' } } },
            },
            selectMenu: {
                slots: {
                    base: 'min-h-[var(--app-control-height-medium,36px)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-0 max-lg:text-[16px]! max-md:min-h-[40px]!',
                    content:
                        'ring-0! border-[length:var(--md-border-width)]! border-[color:color-mix(in_srgb,var(--md-border-color)_45%,transparent)]! rounded-[var(--md-border-radius-large,var(--md-border-radius))] bg-[var(--md-surface)] shadow-[var(--app-elevation-medium,0_2px_8px_rgba(0,0,0,0.08))]',
                    // SelectMenu applies this slot to UInput's wrapper, not its input.
                    input: 'border-0 rounded-none! focus:outline-none! focus-visible:outline-none! max-lg:text-[16px]! [&_input]:rounded-none! [&_input]:border-0! [&_input]:bg-transparent! [&_input]:shadow-none! [&_input]:ring-0!',
                    arrow: 'h-[18px] w-[18px]',
                    item: 'max-md:min-h-[40px]! max-md:text-[16px]!',
                    itemTrailingIcon: 'shrink-0 w-[18px] h-[18px] text-dimmed',
                },
                variants: { size: fieldSizes },
            },
        },
    };
}

export function roundedDefaults() {
    return {
        density: {
            controlHeightSmall: '32px',
            controlHeightMedium: '36px',
            controlHeightLarge: '44px',
            spaceControl: '8px',
            spaceSection: '16px',
        },
        backgrounds: {
            content: {
                base: { color: 'var(--md-surface)' },
            },
            sidebar: { color: 'var(--md-surface)' },
        },
        fonts: {
            sans: 'ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif',
            heading:
                'ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif',
            mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
            baseSize: '16px',
            baseWeight: '400',
        },
    };
}

export function roundedNavSelectors() {
    return {
        '#top-nav .theme-btn': {
            style: {
                border: 'none !important',
            },
        },
        '#top-header .theme-btn': {
            style: {
                border: 'none !important',
                minHeight: '36px',
                minWidth: '36px',
            },
        },
    };
}
