export default defineAppConfig({
    errors: {
        showAbortInfo: false,
        maxToasts: 5,
    },
    ui: {
        dropdownMenu: {
            slots: {
                content: 'or3-action-menu',
            },
        },
        tree: {
            slots: {
                root: '',
                item: 'border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] rounded-[var(--md-border-radius)] mb-2 theme-shadow bg-[var(--md-inverse-surface)]/5 backdrop-blur-sm text-[var(--md-on-surface)]',
                link: 'h-[40px] text-[17px]! hover:bg-black/5 dark:hover:bg-white/5',
            },
        },
        /*modal: {
            slots: {
                content:
                    'fixed border-[var(--md-border-width)] border-[color:var(--md-border-color)] divide-y divide-default flex flex-col focus:outline-none',
                body: 'border-y-[var(--md-border-width)] border-y-[var(--md-inverse-surface)]',
                header: 'border-none bg-primary px-2! sm:px-3! py-0 sm:p-0 min-h-[50px] w-full justify-between flex items-center text-white',
                title: 'text-white dark:text-black font-semibold text-xs sm:text-sm',
                description: 'hidden',
                close: 'top-0 end-0 flex items-center justify-center leading-none h-[32px] w-[32px] p-0 bg-white dark:text-black  dark:hover:bg-white/80',
            },
        },*/
        button: {
            slots: {
                // Make base styles clearly different so it's obvious when applied
                base: [
                    'transition-colors',
                    'cursor-pointer text-start rounded-[var(--md-border-radius-small)]',
                ],
                // Label tweaks are rarely overridden by variants, good to verify
                label: 'truncate tracking-wider',
                leadingIcon: 'shrink-0',
                leadingAvatar: 'shrink-0',
                leadingAvatarSize: '',
                trailingIcon: 'shrink-0',
            },
            variants: {
                variant: {
                    light: 'theme-btn flex items-center justify-center bg-[var(--md-surface)] dark:bg-[var(--md-on-background)] dark:text-black dark:hover:bg-[var(--md-on-background)]/90 backdrop-blur-sm',
                    subtle: 'border-none! shadow-none! bg-transparent! ring-0!',
                    basic: 'border-[length:var(--md-border-width)] shadow-none! drop-shadow-none! hover:bg-[var(--md-primary)]/10 active:bg-[var(--md-primary)]/20 border-[color:var(--md-border-color)] text-[var(--md-on-surface)]',
                    popover:
                        'flex items-center! hover:bg-[var(--md-primary)]/5 active:bg-[var(--md-primary)]/10 justify-start!',
                },
                color: {
                    'inverse-primary':
                        'bg-[var(--md-inverse-primary)] text-tertiary-foreground hover:backdrop-blur-sm hover:bg-[var(--md-inverse-primary)]/80',
                    'on-surface':
                        'bg-[var(--md-surface)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)]',
                },
                // Override size variant so padding wins over defaults
                size: {
                    workspace: { base: 'h-9! min-h-9! px-3! py-1.5! text-[13px]! leading-5! gap-2! max-md:h-[44px]! max-md:min-h-[44px]!', label: 'tracking-normal!', leadingIcon: 'size-[18px]! shrink-0!', trailingIcon: 'size-4! shrink-0!' },
                    touch: { base: 'min-h-[44px]! h-auto! px-3! py-2! justify-center' },
                    modal: { base: 'h-10! min-h-10! px-4! py-0! text-sm! justify-center rounded-[var(--md-border-radius-small,var(--md-border-radius))]' },
                    xs: { base: 'h-[24px] w-[24px] px-0! text-[14px]' },
                    sm: { base: 'h-[32px] px-[12px]! text-[16px]' },
                    md: { base: 'h-[40px] px-[16px]! text-[17px]' },
                    lg: { base: 'h-[56px] px-[24px]! text-[24px]' },
                },
                square: {
                    true: 'px-0! aspect-square! justify-center text-center',
                },
                fieldGroup: {
                    horizontal:
                        'first:rounded-l-[var(--md-border-radius-small)]! first:rounded-r-none! rounded-none! last:rounded-l-none! last:rounded-r-[var(--md-border-radius-small)]!',
                    vertical:
                        'first:rounded-t-[var(--md-border-radius-small)]! first:rounded-b-none! rounded-none! last:rounded-t-none! last:rounded-b-[var(--md-border-radius-small)]!',
                },
            },
        },
        input: {
            slots: {
                base: 'mt-0 rounded-[var(--md-border-radius-small)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] focus:border-[var(--md-primary)] focus:ring-1 focus:ring-[var(--md-primary)]',
            },
            variants: {
                variant: {
                    modal: 'bg-[var(--md-surface-variant)]! border-[color:var(--md-border-color)]! hover:border-[color:var(--md-outline)]! focus:border-[color:var(--md-primary)]! focus-visible:ring-[length:var(--app-focus-ring-width,2px)]! focus-visible:ring-[color:var(--md-focus-ring,var(--md-primary))]! h-10 min-h-10',
                },
                size: {
                    workspace: { base: 'h-10! min-h-10! px-3! py-2! text-[14px]! leading-5! max-md:h-[44px]! max-md:min-h-[44px]! max-md:text-[16px]!', leading: 'ps-3!', trailing: 'pe-3!', leadingIcon: 'size-[18px]!', trailingIcon: 'size-4!' },
                },
                // When using leading/trailing icons, bump padding so text/placeholder doesn't overlap the icon
                leading: { true: 'ps-10!' },
                trailing: { true: 'pe-10!' },
                /*size: {
                    sm: { base: 'h-[32px] px-[12px]! text-[16px]' },
                    md: { base: 'h-[40px] px-[16px]! text-[17px]' },
                    lg: { base: 'h-[56px] px-[24px]! text-[24px]' },
                },*/
            },
        },
        select: {
            variants: { size: { workspace: { base: 'h-10! min-h-10! ps-3! pe-9! py-2! gap-2! text-[13px]! leading-5! max-md:h-[44px]! max-md:min-h-[44px]! max-md:text-[16px]!', leading: 'ps-3!', trailing: 'pe-3!', leadingIcon: 'size-4!', trailingIcon: 'size-4!', item: 'px-3! py-2! text-[13px]! min-h-9! gap-2! max-md:min-h-[44px]!', itemLeadingIcon: 'size-4!', itemTrailingIcon: 'size-4!', itemLabel: 'whitespace-normal! break-words! text-clip!', label: 'px-3 py-2 text-xs', empty: 'p-3 text-sm', content: 'min-w-[180px]' } } },
            slots: {
                base: 'rounded-[var(--md-border-radius-small)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-surface)] text-[var(--md-on-surface)] ring-0! focus:ring-1 focus:ring-[color:var(--md-primary)]',
                content: 'rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-surface)] text-[var(--md-on-surface)] ring-0! theme-shadow',
                item: 'rounded-[var(--md-border-radius-small)] data-highlighted:before:bg-[var(--md-surface-hover)]',
            },
        },
        tabs: {
            slots: {
                trigger: 'text-[var(--md-on-surface-variant)] data-[state=active]:text-[var(--md-on-surface)]',
            },
            variants: {
                variant: {
                    pill: {
                        list: 'bg-[var(--md-surface-container-low)]',
                    },
                    link: {
                        list: 'bg-transparent rounded-none',
                        indicator: 'shadow-none',
                    },
                },
            },
        },
        card: {
            slots: {
                root: 'rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-surface-container-low)] ring-0! theme-shadow',
            },
        },
        formField: {
            slots: {
                base: 'flex flex-col ',
                container: 'mt-1.5!',
                label: 'text-sm font-medium -mb-1 px-1',
                help: 'mt-[4px] text-xs text-[var(--md-secondary)] px-1!',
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
        // Make the toast close button md-sized by default
        toast: {
            slots: {
                root: 'border-[length:var(--md-border-width)] theme-shadow rounded-[var(--md-border-radius)]',
                // Match our md button height (40px) and enforce perfect centering
                close: 'inline-flex items-center justify-center leading-none h-[32px] w-[32px] p-0',
            },
        },
        popover: {
            slots: {
                content:
                    'bg-[var(--md-surface)] text-[var(--md-on-surface)] ring-0 rounded-[var(--md-border-radius)] border-[color:var(--md-border-color)] border-[length:var(--md-border-width)] p-0.5',
            },
        } /*
        tooltip: {
            slots: {
                content: 'border-[var(--md-border-width)] text-[18px]',
            },
        },*/,
        switch: {
            // Retro styled switch theme (square, hard borders, pixel shadow)
            slots: {
                root: 'relative inline-flex items-center select-none ',
                base: 'border-[length:var(--md-border-width)] border-black rounded-[var(--md-border-radius-small)] h-[20px] w-[39px]! cursor-pointer',
                thumb: 'border-[length:var(--md-border-width)] border-black h-[14px]! w-[14px]! ml-[0.5px] rounded-[var(--md-border-radius-small)]',
                label: 'block font-medium text-default cursor-pointer',
            },
        },
        textarea: {
            slots: {
                base: 'mt-0 rounded-[var(--md-border-radius-small)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] focus:border-[var(--md-primary)] focus:ring-1 focus:ring-[var(--md-primary)]',
            },
            variants: {
                variant: {
                    modal: 'bg-[var(--md-surface-variant)]! border-[color:var(--md-border-color)]! hover:border-[color:var(--md-outline)]! focus:border-[color:var(--md-primary)]! focus-visible:ring-[length:var(--app-focus-ring-width,2px)]! focus-visible:ring-[color:var(--md-focus-ring,var(--md-primary))]!',
                },
            },
        },
        selectMenu: {
            slots: {
                base: 'rounded-[var(--md-border-radius-small)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)]',
                content:
                    'ring-0! border-[length:var(--md-border-width)]! border-[color:var(--md-border-color)]! rounded-[var(--md-border-radius)] bg-[var(--md-surface)]',
                input: 'border-0 rounded-none!',
                arrow: 'h-[18px] w-[18px]',
                itemTrailingIcon: 'shrink-0 w-[18px] h-[18px] text-dimmed',
            },
        },
    },
});
