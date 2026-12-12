/**
 * Carbon Theme
 *
 * IBM Carbon Design System (v11). Light mode is Carbon's White theme and dark
 * mode is Gray 100. The full `--cds-*` token set (color, spacing, type, motion)
 * is declared in styles.css under Carbon's own custom-property names; the
 * `--md-*` roles below map the host's Material roles onto those tokens.
 *
 * Spec references: carbondesignsystem.com/elements/{color,spacing,typography,motion}
 * and the component usage pages for button, text input, tabs, modal, toggle,
 * tooltip, notification and UI shell.
 */

import { defineTheme } from '../_shared/define-theme';
import { sidebarOverrides, sidebarCssSelectors } from './styles/sidebar';
import { chatOverrides, chatCssSelectors } from './styles/chat';
import { dashboardOverrides, dashboardStyles } from './styles/dashboard';
import { documentsOverrides, documentsStyles } from './styles/documents';
import { paletteOverrides } from './styles/palette';
import { shellOverrides } from './styles/shell';

// Carbon fields inset text by $spacing-05 (16px); icon slots move with it.
const fieldInset = { base: 'px-4', leading: 'ps-4', trailing: 'pe-4', leadingIcon: 'size-4', trailingIcon: 'size-4' };
const fieldSizes = { sm: fieldInset, md: fieldInset, lg: fieldInset, xl: fieldInset };

// Carbon focus: a 2px $focus border drawn inside the control (outline-offset -2px).
// The theme-wide focus tokens below already default every control to this; the
// recipe keeps it on components whose own styles would otherwise win.
const focusInset =
    'focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-focus,#0f62fe)]! focus-visible:-outline-offset-2!';

// Carbon field anatomy: $field background, 1px $border-strong bottom rule, no radius.
// $field is contextual: styles.css steps it up a layer inside `cds--layer-two`.
// AppModal forms ask for the host's `modal` field variant; Carbon has one field style.
const modalField = 'bg-[var(--cds-field)]! hover:bg-[var(--cds-field-hover)]! border-b-[color:var(--cds-border-strong)]! focus-visible:ring-0!';
const carbonField = [
    'rounded-none! border-0! border-b! border-solid! border-b-[color:var(--cds-border-strong)]!',
    'bg-[var(--cds-field)]! hover:bg-[var(--cds-field-hover)]! text-[var(--cds-text-primary)]',
    'placeholder:text-[var(--cds-text-placeholder)] ring-0! shadow-none!',
    'focus:outline-2! focus:outline-solid! focus:outline-[color:var(--cds-focus,#0f62fe)]! focus:-outline-offset-2!',
    'focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-focus,#0f62fe)]! focus-visible:-outline-offset-2!',
    // Invalid: 2px $support-error border until the field takes focus.
    'not-focus:aria-invalid:outline-2! not-focus:aria-invalid:outline-solid! not-focus:aria-invalid:outline-[color:var(--cds-support-error)]! not-focus:aria-invalid:-outline-offset-2!',
    // Disabled: the fill stays, the rule goes, text drops to $text-disabled.
    'disabled:opacity-100! disabled:border-b-transparent! disabled:text-[color:var(--cds-text-disabled)]! disabled:placeholder:text-[color:var(--cds-text-disabled)]! disabled:hover:bg-[var(--cds-field)]!',
    'transition-[background-color,outline] duration-[var(--cds-duration-fast-01,70ms)] ease-[var(--cds-easing-standard-productive)]',
    'text-[14px] tracking-[0.16px] max-lg:text-[16px]!',
].join(' ');
// Carbon's invalid glyph: 16px $support-error at the field's end.
const invalidGlyph =
    'aria-invalid:bg-(image:--cds-invalid-glyph) aria-invalid:bg-no-repeat aria-invalid:bg-[length:16px_16px]';

const carbonMenu =
    'cds--layer-two rounded-none! ring-0! border-0! bg-[var(--cds-layer-01)] text-[var(--cds-text-primary)] shadow-[0_2px_6px_var(--cds-shadow)] p-0!';
const carbonMenuItem =
    'rounded-none! min-h-[40px] items-center px-4! text-[14px] leading-[18px] tracking-[0.16px] text-[var(--cds-text-secondary)] before:inset-0! before:rounded-none! data-highlighted:text-[var(--cds-text-primary)] data-highlighted:before:bg-[var(--cds-layer-hover-01)]! data-disabled:opacity-100! data-disabled:text-[color:var(--cds-text-disabled)]! max-md:min-h-[48px]! max-md:text-[16px]!';
// Carbon danger menu item: plain until highlighted, then filled $button-danger-primary.
const carbonDangerItem = [{
    color: 'error' as const,
    active: false,
    class: {
        item: 'text-[color:var(--cds-text-secondary)] data-highlighted:text-[color:var(--cds-text-on-color)]! data-highlighted:before:bg-[var(--cds-button-danger-primary)]!',
        itemLeadingIcon: 'text-[color:var(--cds-icon-secondary)] group-data-highlighted:text-[color:var(--cds-icon-on-color)]',
    },
}];
// Carbon dropdown options: $layer-selected on the chosen row, and the list
// opens flush with its field (Nuxt UI offsets it by 8px).
const carbonListbox = `${carbonMenu} data-[side=bottom]:-mt-2 data-[side=top]:-mb-2`;
const carbonOption = `${carbonMenuItem} data-[state=checked]:text-[var(--cds-text-primary)] data-[state=checked]:before:bg-[var(--cds-layer-selected-01)]`;

// Carbon tags are tinted pairs; every filled variant maps onto them.
const tagFill = {
    primary: 'bg-[var(--cds-tag-background-blue)] text-[color:var(--cds-tag-color-blue)]',
    info: 'bg-[var(--cds-tag-background-blue)] text-[color:var(--cds-tag-color-blue)]',
    secondary: 'bg-[var(--cds-tag-background-gray)] text-[color:var(--cds-tag-color-gray)]',
    neutral: 'bg-[var(--cds-tag-background-gray)] text-[color:var(--cds-tag-color-gray)]',
    success: 'bg-[var(--cds-tag-background-green)] text-[color:var(--cds-tag-color-green)]',
    warning: 'bg-[var(--cds-tag-background-yellow)] text-[color:var(--cds-tag-color-yellow)]',
    error: 'bg-[var(--cds-tag-background-red)] text-[color:var(--cds-tag-color-red)]',
} as const;

// Carbon inline notification (low contrast): tinted background, 3px status rule,
// $text-primary copy; only the icon and the edges carry the status color.
const notificationInfo = {
    root: 'bg-[var(--cds-notification-background-info)] border-s-[color:var(--cds-support-info)] ring-[color:color-mix(in_srgb,var(--cds-support-info)_30%,transparent)]',
    icon: 'text-[color:var(--cds-support-info)]',
};
const notificationNeutral = {
    root: 'bg-[var(--cds-layer)] border-s-[color:var(--cds-border-strong)] ring-[color:var(--cds-border-subtle)]',
    icon: 'text-[color:var(--cds-icon-primary)]',
};
const notification = {
    primary: notificationInfo,
    info: notificationInfo,
    secondary: notificationNeutral,
    neutral: notificationNeutral,
    success: {
        root: 'bg-[var(--cds-notification-background-success)] border-s-[color:var(--cds-support-success)] ring-[color:color-mix(in_srgb,var(--cds-support-success)_30%,transparent)]',
        icon: 'text-[color:var(--cds-support-success)]',
    },
    warning: {
        root: 'bg-[var(--cds-notification-background-warning)] border-s-[color:var(--cds-support-warning)] ring-[color:color-mix(in_srgb,var(--cds-support-warning)_50%,transparent)]',
        icon: 'text-[color:var(--cds-support-warning)]',
    },
    error: {
        root: 'bg-[var(--cds-notification-background-error)] border-s-[color:var(--cds-support-error)] ring-[color:color-mix(in_srgb,var(--cds-support-error)_30%,transparent)]',
        icon: 'text-[color:var(--cds-support-error)]',
    },
} as const;
const statusColors = ['primary', 'secondary', 'success', 'info', 'warning', 'error', 'neutral'] as const;

// Carbon modal and side-panel anatomy. styles.css finishes the `cds--modal-*`
// slots, because the shared AppModal shell sets its geometry with `!important`.
const carbonModalHeader =
    'cds--modal-header relative flex shrink-0 items-start justify-between gap-4 ps-4 pe-0 pt-4 pb-2 sm:ps-4 sm:pe-0 min-h-[48px] bg-transparent text-[var(--cds-text-primary)] border-0';
const carbonModalTitle = 'cds--modal-title text-[var(--cds-text-primary)] font-normal text-[20px]! leading-[28px] tracking-normal';
const carbonModalDescription = 'text-[14px] leading-[20px] tracking-[0.16px] text-[var(--cds-text-secondary)]';
const carbonModalClose = `cds--modal-close relative! top-auto! end-auto! -mt-4 ms-auto flex items-center justify-center leading-none size-[48px] p-0 rounded-none! bg-transparent! hover:bg-[var(--cds-layer-hover-01)]! text-[var(--cds-icon-primary)]! ${focusInset}`;

export default defineTheme({
    name: 'carbon',
    displayName: 'Carbon',
    description:
        'IBM Carbon Design System: Plex type, 2x grid, flat layers and productive motion',
    isDefault: false,

    // Carbon draws 1px rules; emphasis rules (selected tab, side-nav marker) are
    // 2-3px and owned by component styles.
    borderWidthSubtle: '1px',
    borderWidth: '1px',
    borderWidthStrong: '2px',
    // Carbon components are square. Radius tokens are 0 at every tier; the few
    // rounded Carbon anatomies (toggle track, tag, radio, avatar) set their own.
    borderRadiusSmall: '0px',
    borderRadius: '0px',
    borderRadiusLarge: '0px',
    density: {
        // Carbon field and button sizes: sm 32, md 40, lg 48.
        controlHeightSmall: '32px',
        controlHeightMedium: '40px',
        controlHeightLarge: '48px',
        // $spacing-03 and $spacing-05.
        spaceControl: '8px',
        spaceSection: '16px',
    },
    // Carbon focus: a 2px $focus border inside the control's edge, with a 1px
    // $focus-inset line inside that on filled controls. Gray 100 focus is white.
    // styles.css aliases --cds-focus and --cds-focus-inset to these tokens.
    focus: {
        ringColor: '#0f62fe',
        ringOffset: '-2px',
        insetColor: '#ffffff',
        dark: {
            ringColor: '#ffffff',
            insetColor: '#161616',
        },
    },
    motion: {
        // $duration-fast-02, $duration-moderate-01, $duration-moderate-02.
        durationFast: '110ms',
        durationMedium: '150ms',
        durationSlow: '240ms',
        // motion(standard | entrance | exit, productive)
        easingStandard: 'cubic-bezier(0.2, 0, 0.38, 0.9)',
        easingEntrance: 'cubic-bezier(0, 0, 0.38, 0.9)',
        easingExit: 'cubic-bezier(0.2, 0, 1, 0.9)',
        // motion(standard, expressive): for larger, more noticeable moves.
        easingEmphasized: 'cubic-bezier(0.4, 0.14, 0.3, 1)',
    },
    elevation: {
        // Carbon is flat: layers are separated by color, not shadow. Floating
        // menus/popovers use the single Carbon drop shadow ($shadow).
        low: 'none',
        medium: '0 2px 6px rgb(0 0 0 / 0.3)',
        high: '0 2px 6px rgb(0 0 0 / 0.3)',
        dark: {
            low: 'none',
            medium: '0 2px 6px rgb(0 0 0 / 0.8)',
            high: '0 2px 6px rgb(0 0 0 / 0.8)',
        },
    },
    // Tags, toggles and radios are the only round Carbon anatomies.
    borderRadiusPill: '9999px',
    // Carbon productive type set, mapped onto the host's 15 type roles.
    // Plex Sans ships 400–700 here, so the light (300) display weights use 400.
    typography: {
        displayLarge: { fontSize: '54px', lineHeight: '64px', fontWeight: '400', letterSpacing: '0px' }, // heading-07
        displayMedium: { fontSize: '42px', lineHeight: '50px', fontWeight: '400', letterSpacing: '0px' }, // heading-06
        displaySmall: { fontSize: '32px', lineHeight: '40px', fontWeight: '400', letterSpacing: '0px' }, // heading-05
        headlineLarge: { fontSize: '32px', lineHeight: '40px', fontWeight: '400', letterSpacing: '0px' }, // heading-05
        headlineMedium: { fontSize: '28px', lineHeight: '36px', fontWeight: '400', letterSpacing: '0px' }, // heading-04
        headlineSmall: { fontSize: '20px', lineHeight: '28px', fontWeight: '400', letterSpacing: '0px' }, // heading-03
        titleLarge: { fontSize: '20px', lineHeight: '28px', fontWeight: '400', letterSpacing: '0px' }, // heading-03
        titleMedium: { fontSize: '16px', lineHeight: '22px', fontWeight: '600', letterSpacing: '0px' }, // heading-compact-02
        titleSmall: { fontSize: '14px', lineHeight: '18px', fontWeight: '600', letterSpacing: '0.16px' }, // heading-compact-01
        bodyLarge: { fontSize: '16px', lineHeight: '24px', fontWeight: '400', letterSpacing: '0px' }, // body-02
        bodyMedium: { fontSize: '14px', lineHeight: '20px', fontWeight: '400', letterSpacing: '0.16px' }, // body-01
        bodySmall: { fontSize: '12px', lineHeight: '16px', fontWeight: '400', letterSpacing: '0.32px' }, // helper-text-01
        labelLarge: { fontSize: '14px', lineHeight: '18px', fontWeight: '400', letterSpacing: '0.16px' }, // body-compact-01
        labelMedium: { fontSize: '12px', lineHeight: '16px', fontWeight: '400', letterSpacing: '0.32px' }, // label-01
        labelSmall: { fontSize: '12px', lineHeight: '16px', fontWeight: '400', letterSpacing: '0.32px' }, // legal-01
    },
    // UI shell: 48px side-nav rail. Carbon has no FAB, so the phone nav's
    // create action is a flush, square 32px primary icon button (styles.css).
    layout: {
        railWidth: 48,
        fabSize: '32px',
        fabRadius: '0px',
    },
    stylesheets: ['~/theme/carbon/styles.css'],
    customComponents: {
        'chat-input': './components/ChatInput.vue',
    },
    componentContractVersion: 1,
    chatEmptyState: {
        heading: 'What can I help you build?',
        description: 'Start a conversation, organize work in a project, or draft a document.',
        hero: false,
        accent: false,
        background: false,
        layout: 'cards',
    },
    colors: {
        // ── White theme ──
        // Primary: $interactive / $button-primary (Blue 60)
        primary: '#0f62fe',
        primaryTint: '#4589ff',
        primaryShade: '#0043ce',
        onPrimary: '#ffffff',
        primaryContainer: '#d0e2ff', // $highlight (Blue 20)
        onPrimaryContainer: '#002d9c', // Blue 80
        primaryBorder: '#0f62fe', // $border-interactive
        primaryHover: '#0050e6', // $button-primary-hover
        primaryActive: '#002d9c', // $button-primary-active
        inversePrimary: '#78a9ff', // $link-inverse

        // Secondary: $button-secondary (Gray 80)
        secondary: '#393939',
        onSecondary: '#ffffff',
        secondaryContainer: '#e0e0e0', // $layer-accent-01
        onSecondaryContainer: '#161616',

        // Tertiary: $link-primary-hover / Blue 70
        tertiary: '#0043ce',
        onTertiary: '#ffffff',
        tertiaryContainer: '#edf5ff', // Blue 10
        onTertiaryContainer: '#002d9c',

        // Surfaces: $background, $layer-01 and the hover/active ladder
        surface: '#ffffff', // $background
        surfaceHover: '#e8e8e8', // $layer-hover-01
        surfaceActive: '#c6c6c6', // $layer-active-01
        onSurface: '#161616', // $text-primary
        surfaceVariant: '#f4f4f4', // $layer-01
        onSurfaceVariant: '#525252', // $text-secondary
        inverseSurface: '#393939', // $background-inverse
        inverseOnSurface: '#ffffff', // $text-inverse

        surfaceContainerLowest: '#ffffff', // $layer-02
        surfaceContainerLow: '#f4f4f4', // $layer-01
        surfaceContainer: '#f4f4f4',
        surfaceContainerHigh: '#e8e8e8',
        surfaceContainerHighest: '#e0e0e0', // $layer-accent-01

        // Borders
        outline: '#8d8d8d', // $border-strong-01
        outlineVariant: '#c6c6c6', // $border-subtle-01
        borderColor: '#e0e0e0', // $border-subtle-00

        // Support colors
        success: '#24a148', // $support-success
        warning: '#f1c21b', // $support-warning
        error: '#da1e28', // $support-error / $button-danger-primary
        onError: '#ffffff',
        errorHover: '#b81921', // $button-danger-hover
        errorActive: '#750e13', // $button-danger-active
        errorContainer: '#fff1f1', // $notification-background-error
        onErrorContainer: '#161616',
        // Info is a quiet surface in this host; Carbon's info notification background.
        info: '#edf5ff', // $notification-background-info
        infoHover: '#d0e2ff',
        infoActive: '#a6c8ff',
        onInfo: '#161616',
        // Menus and dialogs are $layer-01 in both modes.
        menuSurface: 'var(--md-surface-container-low)',
        // $overlay: the modal scrim.
        dialogBackdrop: 'rgba(22, 22, 22, 0.5)',

        // Nuxt UI text roles follow Carbon's text tokens.
        textHighlighted: 'var(--md-on-surface)', // $text-primary
        textToned: 'var(--md-on-surface-variant)', // $text-secondary
        textMuted: 'var(--md-on-surface-variant)', // $text-secondary
        textDimmed: '#6f6f6f', // $text-helper

        dark: {
            // ── Gray 100 theme ──
            primary: '#0f62fe', // $button-primary stays Blue 60
            primaryTint: '#78a9ff',
            primaryShade: '#0043ce',
            onPrimary: '#ffffff',
            primaryContainer: '#002d9c', // $highlight (Blue 80)
            onPrimaryContainer: '#d0e2ff',
            primaryBorder: '#4589ff', // $border-interactive
            primaryHover: '#0050e6',
            primaryActive: '#002d9c',
            inversePrimary: '#0f62fe',

            secondary: '#6f6f6f', // $button-secondary
            onSecondary: '#ffffff',
            secondaryContainer: '#393939', // $layer-accent-01
            onSecondaryContainer: '#f4f4f4',

            tertiary: '#78a9ff', // $link-primary
            onTertiary: '#161616',
            tertiaryContainer: '#001d6c',
            onTertiaryContainer: '#d0e2ff',

            surface: '#161616', // $background
            surfaceHover: '#333333', // $layer-hover-01
            surfaceActive: '#525252', // $layer-active-01
            onSurface: '#f4f4f4', // $text-primary
            surfaceVariant: '#262626', // $layer-01
            onSurfaceVariant: '#c6c6c6', // $text-secondary
            inverseSurface: '#f4f4f4', // $background-inverse
            inverseOnSurface: '#161616', // $text-inverse

            surfaceContainerLowest: '#161616',
            surfaceContainerLow: '#262626', // $layer-01
            surfaceContainer: '#262626',
            surfaceContainerHigh: '#393939', // $layer-02
            surfaceContainerHighest: '#525252', // $layer-03

            outline: '#6f6f6f', // $border-strong-01
            outlineVariant: '#525252', // $border-subtle-01
            borderColor: '#393939', // $border-subtle-00

            success: '#42be65',
            warning: '#f1c21b',
            error: '#fa4d56', // $support-error
            onError: '#ffffff',
            errorHover: '#b81921',
            errorActive: '#750e13',
            errorContainer: '#393939',
            onErrorContainer: '#f4f4f4',
            info: '#393939', // $notification-background-info (g100)
            infoHover: '#474747',
            infoActive: '#525252',
            onInfo: '#f4f4f4',

            textDimmed: '#a8a8a8', // $text-helper
            dialogBackdrop: 'rgba(0, 0, 0, 0.65)',
        },
    },

    backgrounds: {
        content: {
            base: { color: 'var(--md-surface)' },
        },
        sidebar: { color: 'var(--md-surface)' },
    },

    fonts: {
        sans: '"IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, ".SFNSText-Regular", sans-serif',
        heading:
            '"IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, ".SFNSText-Regular", sans-serif',
        mono: '"IBM Plex Mono", system-ui, "Menlo", "DejaVu Sans Mono", "Bitstream Vera Sans Mono", Courier, monospace',
        baseSize: '16px',
        baseWeight: '400',
    },

    overrides: {
        input: {
            ui: {
                root: '',
                variants: {
                    variant: {
                        outline: 'text-highlighted ring-0',
                    },
                    size: {
                        sm: { base: 'h-[32px] text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!' },
                        md: { base: 'h-[40px] text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!' },
                        lg: { base: 'h-[48px] text-[14px]!' },
                    },
                },
            },
        },
        selectmenu: {
            ui: {
                base: 'text-[14px] leading-[18px] max-md:min-h-[40px]! max-md:text-[16px]!',
                value: 'text-[14px] max-md:text-[16px]!',
                placeholder: 'text-[14px] max-md:text-[16px]!',
                label: 'text-[14px] max-md:text-[16px]!',
                item: 'text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!',
                itemLabel: 'text-[14px] max-md:text-[16px]!',
                content: 'text-[14px] max-md:text-[16px]!',
            },
        },

        ...chatOverrides,
        ...sidebarOverrides,
        ...dashboardOverrides,
        ...documentsOverrides,
        ...paletteOverrides,
        ...shellOverrides,
    },
    cssSelectors: {
        ...sidebarCssSelectors,
        ...chatCssSelectors,
        ...dashboardStyles,
        ...documentsStyles,
        '#top-nav .theme-btn': {
            style: {
                border: 'none !important',
            },
        },
        '#top-header .theme-btn': {
            style: {
                border: 'none !important',
                minHeight: '40px',
                minWidth: '40px',
            },
        },
    },
    ui: {
        // Carbon tooltip: $background-inverse, body-compact-01, 2px radius, no shadow.
        tooltip: {
            slots: {
                content:
                    'border-0 ring-0 rounded-[2px] bg-[var(--cds-background-inverse,#393939)] text-[var(--cds-text-inverse,#ffffff)] shadow-none h-auto min-h-[24px] px-4 py-0.5 text-[14px] leading-[18px] tracking-[0.16px] font-normal',
                arrow: 'fill-[var(--cds-background-inverse,#393939)]',
            },
        },
        tree: {
            slots: {
                root: '',
                item: 'border-0 rounded-none mb-0 bg-transparent text-[var(--cds-text-secondary)]',
                link: 'h-[32px] rounded-none! text-[14px]! font-semibold tracking-[0.16px] hover:bg-[var(--cds-background-hover)] hover:text-[var(--cds-text-primary)] max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
        // Carbon modal: $layer-01 container, 0 radius, heading-03 title,
        // 48px close button flush top-right, full-bleed footer, $overlay scrim.
        // Nuxt UI sets the scrim, ring and shadow in variants, which beat slots.
        modal: {
            slots: {
                overlay: 'fixed inset-0',
                content:
                    'cds--layer-two border-0 divide-y-0 flex flex-col focus:outline-none bg-[var(--cds-layer-01,#f4f4f4)]',
                body: 'px-4 pt-2 pb-8 sm:px-4 sm:pt-2 sm:pb-8',
                header: carbonModalHeader,
                title: carbonModalTitle,
                description: carbonModalDescription,
                close: carbonModalClose,
                footer: 'cds--modal-footer p-0 sm:px-0 gap-0',
            },
            variants: {
                overlay: { true: { overlay: 'bg-[var(--cds-overlay)]' } },
                fullscreen: { false: { content: 'rounded-none shadow-none ring-0' } },
            },
        },
        // Carbon side panel: the modal's anatomy, docked to an edge.
        slideover: {
            slots: {
                overlay: 'fixed inset-0 bg-[var(--cds-overlay)]',
                content:
                    'cds--layer-two border-0 divide-y-0 rounded-none! ring-0 sm:ring-0 shadow-none sm:shadow-none bg-[var(--cds-layer-01)]',
                header: carbonModalHeader,
                title: carbonModalTitle,
                description: carbonModalDescription,
                close: carbonModalClose,
                body: 'px-4 pt-2 pb-8 sm:px-4 sm:pt-2 sm:pb-8',
                footer: 'cds--modal-footer p-0 sm:px-0 gap-0',
            },
        },
        // Carbon button: square, left-aligned label, body-compact-01 type,
        // 48/40/32 heights, productive fast-02 color transitions, no press scale.
        button: {
            slots: {
                base: [
                    'transition-[color,background-color,border-color,box-shadow,outline-color] duration-[var(--cds-duration-fast-02,110ms)] ease-[var(--cds-easing-standard-productive,cubic-bezier(0.2,0,0.38,0.9))]',
                    'cursor-pointer text-start rounded-none! font-normal tracking-[0.16px]',
                    focusInset,
                    'disabled:bg-[var(--cds-button-disabled)]! disabled:text-[var(--cds-text-on-color-disabled)]! disabled:opacity-100! aria-disabled:bg-[var(--cds-button-disabled)]! aria-disabled:text-[var(--cds-text-on-color-disabled)]! aria-disabled:opacity-100!',
                ],
                label: 'truncate',
                leadingIcon: 'shrink-0 size-4',
                leadingAvatar: 'shrink-0',
                leadingAvatarSize: '',
                trailingIcon: 'shrink-0 size-4',
            },
            variants: {
                variant: {
                    light: 'theme-btn flex items-center justify-center bg-transparent border-0 text-[var(--cds-icon-primary)] hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)]',
                    subtle: 'border-none! shadow-none! bg-transparent! ring-0!',
                    basic: 'border-0 shadow-none! hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] text-[var(--cds-text-primary)]',
                    popover:
                        'flex items-center! hover:bg-[var(--cds-layer-hover-01)] active:bg-[var(--cds-layer-active-01)] justify-start! border-0 text-[var(--cds-text-secondary)] hover:text-[var(--cds-text-primary)]',
                    // Carbon ghost: $link-primary text, $background-hover fill.
                    ghost: 'font-normal border-0 bg-transparent hover:bg-[var(--cds-background-hover)]! active:bg-[var(--cds-background-active)]! disabled:bg-transparent! disabled:text-[var(--cds-text-disabled)]! aria-disabled:bg-transparent! aria-disabled:text-[var(--cds-text-disabled)]!',
                    // Carbon tertiary: 1px $button-tertiary border; fills on hover.
                    outline:
                        'border border-solid border-[color:var(--cds-button-tertiary)] text-[var(--cds-button-tertiary)] bg-transparent ring-0! hover:bg-[var(--cds-button-tertiary-hover)]! hover:text-[var(--cds-text-inverse)]! active:bg-[var(--cds-button-tertiary-active)]! disabled:bg-transparent! disabled:border-[color:var(--cds-button-disabled)]! disabled:text-[var(--cds-text-disabled)]!',
                    // No Carbon counterpart: a quiet fill one layer above its surface.
                    soft: 'border-0 bg-[var(--cds-layer)] hover:bg-[var(--cds-layer-hover)]! active:bg-[var(--cds-layer-active-01)]! text-[var(--cds-text-primary)]',
                },
                color: {
                    primary: 'text-[color:var(--md-on-primary)]',
                    'inverse-primary':
                        'bg-[var(--md-inverse-primary)] hover:bg-[var(--md-inverse-primary)]/80',
                    'on-surface':
                        'bg-transparent text-[var(--cds-text-primary)] hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)]',
                    error: 'text-[var(--md-on-error)] hover:bg-[var(--cds-button-danger-hover)] active:bg-[var(--cds-button-danger-active)]',
                },
                size: {
                    xs: { base: 'h-[24px] px-[8px]! text-[12px] tracking-[0.32px] max-md:min-h-[40px]! max-md:px-[15px]! max-md:text-[16px]!' },
                    sm: {
                        base: 'h-[32px] px-[15px]! gap-2 text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!',
                        leadingIcon: 'shrink-0 size-4',
                        trailingIcon: 'shrink-0 size-4',
                    },
                    md: { base: 'h-[40px] px-[15px]! gap-2 text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    lg: { base: 'h-[48px] px-[15px]! gap-2 text-[14px]', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    xl: { base: 'h-[64px] px-[15px]! gap-2 text-[14px] items-start pt-[14px]!', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    // Host sizes for tool panes, touch rows and dialog footers, on Carbon's 40/48 steps.
                    workspace: { base: 'h-[40px]! min-h-[40px]! gap-2 px-[15px]! py-0! text-[14px]! leading-[18px]!', leadingIcon: 'size-4!', trailingIcon: 'size-4!' },
                    touch: { base: 'min-h-[48px]! px-[15px]! py-0! text-[14px]' },
                    modal: { base: 'h-[40px]! min-h-[40px]! px-[15px]! py-0! text-[14px]! rounded-none' },
                    'sb-square': {
                        base: 'h-[40px] w-[40px] text-[16px] max-md:min-h-[40px]! max-md:min-w-[40px]!',
                        trailingIcon: 'shrink-0 size-4',
                        leadingIcon: 'shrink-0 size-4',
                    },
                    'sb-base': {
                        base: 'bg-transparent hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] border-0! shadow-none! text-[var(--cds-text-primary)] h-[40px] max-md:min-h-[40px]! max-md:text-[16px]!',
                        trailingIcon: 'shrink-0 size-4',
                        leadingIcon: 'shrink-0 size-4',
                    },
                },
                square: {
                    true: 'px-0! aspect-square! justify-center text-center',
                    false: '',
                },
                // Full-width buttons keep the label on the leading edge, icon trailing.
                block: { true: { base: 'w-full justify-start', trailingIcon: 'ms-auto' } },
                fieldGroup: {
                    horizontal: 'rounded-none!',
                    vertical: 'rounded-none!',
                },
            },
            compoundVariants: [
                // Carbon primary / secondary / danger: solid fills with token hovers.
                { color: 'primary', variant: 'solid', class: 'bg-[var(--cds-button-primary)] hover:bg-[var(--cds-button-primary-hover)] active:bg-[var(--cds-button-primary-active)] text-[var(--cds-text-on-color)] focus-visible:shadow-[inset_0_0_0_1px_var(--cds-focus),inset_0_0_0_3px_var(--cds-focus-inset)]!' },
                { color: 'secondary', variant: 'solid', class: 'bg-[var(--cds-button-secondary)] hover:bg-[var(--cds-button-secondary-hover)] active:bg-[var(--cds-button-secondary-active)] text-[var(--cds-text-on-color)] focus-visible:shadow-[inset_0_0_0_1px_var(--cds-focus),inset_0_0_0_3px_var(--cds-focus-inset)]!' },
                { color: 'neutral', variant: 'solid', class: 'bg-[var(--cds-button-secondary)] hover:bg-[var(--cds-button-secondary-hover)] active:bg-[var(--cds-button-secondary-active)] text-[var(--cds-text-on-color)] focus-visible:shadow-[inset_0_0_0_1px_var(--cds-focus),inset_0_0_0_3px_var(--cds-focus-inset)]!' },
                { color: 'error', variant: 'solid', class: 'bg-[var(--cds-button-danger-primary)] hover:bg-[var(--cds-button-danger-hover)] active:bg-[var(--cds-button-danger-active)] text-[var(--cds-text-on-color)] focus-visible:shadow-[inset_0_0_0_1px_var(--cds-focus),inset_0_0_0_3px_var(--cds-focus-inset)]!' },
                // Ghost buttons: $link-primary for primary, $text-primary for neutral.
                { color: 'primary', variant: 'ghost', class: 'text-[var(--cds-link-primary)]' },
                { color: 'neutral', variant: 'ghost', class: 'text-[var(--cds-text-primary)]' },
                { color: 'error', variant: 'ghost', class: 'text-[var(--cds-button-danger-secondary)] hover:bg-[var(--cds-button-danger-hover)]! hover:text-[var(--cds-text-on-color)]!' },
                // Neutral outline maps to Carbon's tertiary in the text color.
                { color: 'neutral', variant: 'outline', class: 'border-[color:var(--cds-border-strong-01)] text-[var(--cds-text-primary)] hover:bg-[var(--cds-background-hover)]! hover:text-[var(--cds-text-primary)]! active:bg-[var(--cds-background-active)]!' },
                // Roles Carbon has no button for keep one legible treatment each.
                { color: 'secondary', variant: 'outline', class: 'border-[color:var(--cds-border-strong-01)] text-[var(--cds-text-primary)] hover:bg-[var(--cds-background-hover)]! hover:text-[var(--cds-text-primary)]! active:bg-[var(--cds-background-active)]!' },
                { color: 'success', variant: 'outline', class: 'border-success text-success hover:bg-[var(--cds-background-hover)]! hover:text-success! active:bg-[var(--cds-background-active)]!' },
                { color: 'warning', variant: 'outline', class: 'border-warning text-warning hover:bg-[var(--cds-background-hover)]! hover:text-warning! active:bg-[var(--cds-background-active)]!' },
                // `info` is the host's quiet fill (see themes/api-reference.md), so its text is $text-primary.
                { color: 'info', variant: 'solid', class: 'bg-[var(--md-info)] hover:bg-[var(--md-info-hover)] active:bg-[var(--md-info-active)] text-[color:var(--cds-text-primary)]' },
                { color: 'info', variant: ['soft', 'subtle', 'ghost', 'link'], class: 'text-[color:var(--cds-link-primary)]' },
                { color: ['primary', 'info'], variant: 'outline', class: 'text-[color:var(--cds-button-tertiary)]' },
                { color: 'primary', variant: 'subtle', class: 'text-[color:var(--cds-link-primary)]' },
                { color: 'secondary', variant: ['soft', 'subtle', 'ghost', 'link'], class: 'text-[color:var(--cds-text-primary)]' },
                { color: ['success', 'warning'], variant: 'solid', class: 'text-[color:var(--cds-text-inverse)]' },
                { color: 'primary', variant: 'soft', class: 'bg-[var(--cds-layer)] text-[color:var(--cds-link-primary)]' },
                { color: 'neutral', variant: 'soft', class: 'bg-[var(--cds-layer)] text-[color:var(--cds-text-primary)]' },
                { color: 'secondary', variant: 'soft', class: 'bg-[var(--cds-layer)]' },
                { color: 'error', variant: 'soft', class: 'bg-[var(--cds-layer)] text-[color:var(--cds-button-danger-secondary)] hover:bg-[var(--cds-button-danger-hover)]! hover:text-[var(--cds-text-on-color)]! active:bg-[var(--cds-button-danger-active)]!' },
                { color: ['primary', 'neutral'], variant: 'link', class: 'text-[color:var(--cds-link-primary)] hover:text-[color:var(--cds-link-primary-hover)] hover:underline' },
                { color: 'error', variant: 'outline', class: 'border-[color:var(--cds-button-danger-secondary)] text-[var(--cds-button-danger-secondary)] hover:bg-[var(--cds-button-danger-hover)]! hover:text-[var(--cds-text-on-color)]!' },
            ],
        },
        input: {
            slots: {
                base: `${carbonField} ${invalidGlyph} aria-invalid:bg-[position:right_16px_center] aria-invalid:pe-10!`,
                leadingIcon: 'size-4 text-[var(--cds-icon-secondary)]',
                trailingIcon: 'size-4 text-[var(--cds-icon-secondary)]',
            },
            variants: {
                variant: { modal: modalField },
                leading: { true: 'ps-11!' },
                trailing: { true: 'pe-11! aria-invalid:bg-none' },
                size: {
                    xs: { base: 'h-[24px] px-2! text-[12px] max-md:min-h-[40px]! max-md:text-[16px]!' },
                    sm: { base: 'h-[32px] px-4! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-4', trailing: 'pe-4' },
                    md: { base: 'h-[40px] px-4! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-4', trailing: 'pe-4', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    lg: { base: 'h-[48px] px-4! text-[14px]', leading: 'ps-4', trailing: 'pe-4', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    xl: { base: 'h-[48px] px-4! text-[14px]', leading: 'ps-4', trailing: 'pe-4', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                    workspace: { base: 'h-[40px]! min-h-[40px]! px-4! text-[14px]! max-md:text-[16px]!', leading: 'ps-4!', trailing: 'pe-4!', leadingIcon: 'size-4!' },
                },
            },
        },
        select: {
            slots: {
                base: `min-h-[40px] ${carbonField} max-md:min-h-[40px]!`,
                content: carbonListbox,
                group: 'p-0',
                item: carbonOption,
                trailingIcon: 'size-4 text-[var(--cds-icon-primary)] group-disabled:text-[var(--cds-icon-disabled)]',
            },
            variants: { size: fieldSizes },
        },
        // Carbon line tabs: 2px $border-subtle rule, selected 2px
        // $border-interactive with heading-compact-01 weight.
        tabs: {
            slots: {
                list: 'rounded-none! p-0! gap-0',
                trigger: [
                    'rounded-none! text-[14px] tracking-[0.16px] text-[var(--cds-text-secondary)] data-[state=active]:text-[var(--cds-text-primary)] data-[state=active]:font-semibold hover:text-[var(--cds-text-primary)]',
                    'transition-[color,border-color,background-color] duration-[var(--cds-duration-fast-02,110ms)] ease-[var(--cds-easing-standard-productive)]',
                    focusInset,
                    'max-md:min-h-[40px]! max-md:text-[16px]!',
                ],
            },
            variants: {
                variant: {
                    // Carbon content switcher: 1px $border-inverse frame, $layer-selected-inverse selection.
                    pill: {
                        list: 'rounded-none! bg-transparent! p-0! gap-0 ring-1! ring-inset! ring-[var(--cds-border-inverse)]!',
                        indicator: 'rounded-none! shadow-none! inset-y-0! bg-[var(--cds-layer-selected-inverse)]!',
                        trigger: 'rounded-none! min-h-[40px] px-4 font-normal! text-[var(--cds-text-secondary)]! hover:bg-[var(--cds-layer-hover-01)] hover:text-[var(--cds-text-primary)]! data-[state=active]:text-[var(--cds-text-inverse)]! data-[state=active]:hover:bg-transparent [&:not(:first-child)]:border-s [&:not(:first-child)]:border-[var(--cds-border-subtle-01)] data-[state=active]:border-transparent',
                    },
                    link: {
                        list: 'rounded-none! bg-transparent border-b-2! border-[var(--cds-border-subtle-01)]!',
                        indicator: 'rounded-none! shadow-none! h-[2px]! bg-[var(--cds-border-interactive)]! -bottom-[2px]!',
                        trigger: 'rounded-none! h-[40px] px-4! font-normal text-[color:var(--cds-text-secondary)]! hover:text-[color:var(--cds-text-primary)]! data-[state=active]:text-[color:var(--cds-text-primary)]! data-[state=active]:font-semibold data-disabled:text-[color:var(--cds-text-disabled)]! hover:data-[state=inactive]:not-disabled:shadow-[0_2px_0_var(--cds-border-strong-01)]',
                    },
                },
            },
        },
        // Carbon tile: one layer above its surface, square, flat, undivided.
        card: {
            slots: {
                root: 'rounded-none! border-0 ring-0! shadow-none!',
                // The tile is $layer; what sits inside it is one layer further up.
                header: 'cds--layer-two p-4!',
                title: 'text-[14px] leading-[18px] font-semibold tracking-[0.16px]',
                body: 'cds--layer-two p-4!',
                footer: 'cds--layer-two p-4!',
            },
            variants: {
                variant: {
                    outline: { root: 'bg-[var(--cds-layer)] divide-y-0' },
                    soft: { root: 'bg-[var(--cds-layer)] divide-y-0' },
                    subtle: { root: 'bg-[var(--cds-layer)] divide-y-0' },
                },
            },
        },
        formField: {
            slots: {
                base: 'flex flex-col',
                // Carbon label-01: 12/16, 0.32px tracking, $text-secondary, 8px above the field.
                hint: 'text-[12px] leading-4 tracking-[0.32px] text-[var(--cds-text-helper)]',
                label: 'text-[12px] leading-4 tracking-[0.32px] font-normal text-[var(--cds-text-secondary)] mb-1 px-0 max-md:text-[14px]!',
                // Carbon helper-text-01: $text-helper.
                help: 'mt-1 text-[12px] leading-4 tracking-[0.32px] text-[var(--cds-text-helper)] px-0! max-md:text-[13px]!',
                description: 'text-[12px] leading-4 tracking-[0.32px] text-[var(--cds-text-helper)]',
                error: 'mt-1 text-[12px] leading-4 tracking-[0.32px] text-[var(--cds-text-error)]',
            },
        },
        fieldGroup: {
            base: 'relative',
            variants: {
                orientation: {
                    horizontal: 'inline-flex items-center space-x-0 gap-px',
                    vertical: 'flex flex-col gap-px',
                },
            },
        },
        alert: {
            slots: {
                root: 'rounded-none border-0 border-s-[3px] border-solid ring-1 ring-inset min-h-[48px] py-[14px] ps-[13px] pe-4 gap-4 text-[color:var(--cds-text-primary)]',
                title: 'text-[14px] leading-[18px] font-semibold tracking-[0.16px]',
                description: 'text-[14px] leading-[18px] tracking-[0.16px] opacity-100',
                icon: 'size-5',
                close: `size-[48px] -my-[14px] -me-4 flex items-center justify-center rounded-none! text-[color:var(--cds-icon-primary)]! hover:bg-[var(--cds-background-hover)]! ${focusInset}`,
            },
            compoundVariants: statusColors.map((color) => ({
                color,
                variant: ['solid', 'outline', 'soft', 'subtle'],
                class: {
                    root: `ring-1 ring-inset text-[color:var(--cds-text-primary)] ${notification[color].root}`,
                    icon: notification[color].icon,
                },
            })),
        },
        // Carbon toast notification: the same anatomy, floating. styles.css draws
        // the 20px status icon (`cds--toast`) when the caller passes none.
        toast: {
            slots: {
                root: 'cds--toast border-0 border-s-[3px] border-solid rounded-none! ring-1 ring-inset shadow-[0_2px_6px_var(--cds-shadow)] ps-[13px] gap-4',
                title: 'text-[14px] leading-[18px] font-semibold tracking-[0.16px] text-[var(--cds-text-primary)]',
                description: 'text-[14px] leading-[18px] tracking-[0.16px] text-[var(--cds-text-primary)]',
                close: `inline-flex items-center justify-center leading-none h-[48px] w-[48px] -mt-4 -me-4 p-0 rounded-none! text-[color:var(--cds-icon-primary)]! hover:bg-[var(--cds-background-hover)]! max-md:min-h-[48px]! max-md:min-w-[48px]! ${focusInset}`,
                // Carbon actionable toast: small tertiary buttons.
                actions: '[&>button:not([data-slot=close])]:h-8! [&>button:not([data-slot=close])]:px-[15px]! [&>button:not([data-slot=close])]:text-[14px]! [&>button:not([data-slot=close])]:bg-transparent! [&>button:not([data-slot=close])]:border! [&>button:not([data-slot=close])]:border-[color:var(--cds-button-tertiary)]! [&>button:not([data-slot=close])]:text-[color:var(--cds-button-tertiary)]! [&>button:not([data-slot=close])]:hover:bg-[var(--cds-button-tertiary-hover)]! [&>button:not([data-slot=close])]:hover:text-[color:var(--cds-text-inverse)]!',
                // Carbon toasts carry no countdown bar.
                progress: 'hidden',
            },
            variants: {
                color: Object.fromEntries(statusColors.map((color) => [color, {
                    ...notification[color],
                    root: `cds--toast-${color} ${notification[color].root}`,
                }])),
            },
        },
        toaster: {
            compoundVariants: [
                // Toasts open below the 48px UI-shell header, not over its actions.
                { position: ['top-left', 'top-center', 'top-right'], class: { viewport: 'top-16' } },
            ],
        },
        // Carbon popover/overflow menu: $layer-01, single drop shadow, square.
        popover: {
            slots: {
                content: carbonMenu,
            },
        },
        dropdownMenu: {
            slots: {
                content: carbonMenu,
                group: 'p-0',
                item: carbonMenuItem,
                separator: 'bg-[var(--cds-border-subtle-01)] my-0 mx-0',
                label: 'px-4 py-2 text-[12px] tracking-[0.32px] text-[var(--cds-text-secondary)] font-normal',
                itemLeadingIcon: 'size-4 group-data-disabled:text-[color:var(--cds-icon-disabled)]',
            },
            compoundVariants: carbonDangerItem,
        },
        contextMenu: {
            slots: {
                content: carbonMenu,
                group: 'p-0',
                item: carbonMenuItem,
                separator: 'bg-[var(--cds-border-subtle-01)] my-0 mx-0',
                label: 'px-4 py-2 text-[12px] tracking-[0.32px] text-[var(--cds-text-secondary)] font-normal',
                itemLeadingIcon: 'size-4 group-data-disabled:text-[color:var(--cds-icon-disabled)]',
            },
            compoundVariants: carbonDangerItem,
        },
        // Carbon toggle: 48x24 pill track, $toggle-off / $support-success,
        // 18px $icon-on-color handle, fast-01 productive transition.
        switch: {
            slots: {
                root: 'relative flex items-start max-md:min-h-[40px] max-md:items-center',
                base: [
                    'inline-flex items-center shrink-0 rounded-full border-0 data-[state=unchecked]:bg-[var(--cds-toggle-off)]! data-[state=checked]:bg-[var(--cds-support-success)]!',
                    'focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--cds-focus-inset),0_0_0_3px_var(--cds-focus)]',
                    'transition-[background-color] duration-[var(--cds-duration-fast-01,70ms)] ease-[var(--cds-easing-standard-productive)]',
                    'disabled:opacity-100! disabled:data-[state=checked]:bg-[var(--cds-button-disabled)]! disabled:data-[state=unchecked]:bg-[var(--cds-button-disabled)]!',
                ],
                container: 'flex items-center',
                thumb: 'group pointer-events-none rounded-full bg-[var(--cds-icon-on-color,#ffffff)]! shadow-none ring-0 transition-transform duration-[var(--cds-duration-fast-01,70ms)] ease-[var(--cds-easing-standard-productive)] data-[state=unchecked]:translate-x-[3px] flex items-center justify-center',
                icon: 'hidden',
                wrapper: 'ms-2',
                label: 'block font-normal text-[14px] tracking-[0.16px] text-[var(--cds-text-primary)]',
                description: 'text-[12px] tracking-[0.32px] text-[var(--cds-text-helper)]',
            },
            variants: {
                size: {
                    xs: {
                        base: 'w-8 h-4',
                        container: 'h-4',
                        thumb: 'size-2.5 data-[state=checked]:translate-x-[19px]',
                        wrapper: 'text-xs',
                    },
                    // Carbon small toggle: 32x16.
                    sm: {
                        base: 'w-8 h-4',
                        container: 'h-4',
                        thumb: 'size-2.5 data-[state=checked]:translate-x-[19px]',
                        wrapper: 'text-sm',
                    },
                    // Carbon default toggle: 48x24 with an 18px handle.
                    md: {
                        base: 'w-12 h-6',
                        container: 'h-6',
                        thumb: 'size-[18px] data-[state=checked]:translate-x-[27px]',
                        wrapper: 'text-sm',
                    },
                    lg: {
                        base: 'w-12 h-6',
                        container: 'h-6',
                        thumb: 'size-[18px] data-[state=checked]:translate-x-[27px]',
                        wrapper: 'text-sm',
                    },
                },
                disabled: { true: { root: 'opacity-100', label: 'text-[color:var(--cds-text-disabled)]', description: 'text-[color:var(--cds-text-disabled)]' } },
            },
        },
        // Carbon checkbox: 16px, 1px $icon-primary border, filled $icon-primary when checked.
        checkbox: {
            slots: {
                base: 'rounded-[2px]! ring-0! border border-solid border-[var(--cds-icon-primary)] data-[state=checked]:bg-[var(--cds-icon-primary)] data-[state=checked]:border-[var(--cds-icon-primary)] data-[state=indeterminate]:bg-[var(--cds-icon-primary)] disabled:border-[color:var(--cds-icon-disabled)]! disabled:data-[state=checked]:bg-[var(--cds-icon-disabled)] disabled:data-[state=checked]:border-transparent! focus-visible:outline-2 focus-visible:outline-[color:var(--cds-focus)] focus-visible:outline-offset-1',
                // The box itself is filled; Nuxt UI would tint the indicator with the color role.
                indicator: 'bg-transparent!',
                icon: 'text-[var(--cds-icon-inverse)]!',
                label: 'text-[14px] tracking-[0.16px] font-normal text-[var(--cds-text-primary)]',
                description: 'text-[12px] tracking-[0.32px] text-[var(--cds-text-helper)]',
            },
            variants: {
                size: { xs: { base: 'size-4', icon: 'size-3.5' }, sm: { base: 'size-4', icon: 'size-3.5' } },
                disabled: { true: { root: 'opacity-100', label: 'text-[color:var(--cds-text-disabled)]', description: 'text-[color:var(--cds-text-disabled)]' } },
            },
        },
        radioGroup: {
            slots: {
                legend: 'mb-2 text-[12px] leading-4 tracking-[0.32px] font-normal text-[var(--cds-text-secondary)]',
                base: 'ring-0! border border-solid border-[var(--cds-icon-primary)] data-[state=checked]:border-[var(--cds-icon-primary)] data-[state=checked]:bg-transparent! disabled:border-[color:var(--cds-icon-disabled)]! focus-visible:outline-2 focus-visible:outline-[color:var(--cds-focus)] focus-visible:outline-offset-1',
                indicator: 'after:bg-[var(--cds-icon-primary)]! data-disabled:after:bg-[var(--cds-icon-disabled)]! bg-transparent!',
                label: 'text-[14px] tracking-[0.16px] font-normal text-[var(--cds-text-primary)]',
            },
            variants: {
                disabled: { true: { item: 'opacity-100', label: 'text-[color:var(--cds-text-disabled)]' } },
            },
        },
        // Carbon slider: 2px track, 14px solid handle that turns $interactive on use.
        slider: {
            slots: {
                track: 'rounded-none bg-[var(--cds-border-subtle)]',
                range: 'rounded-none bg-[var(--cds-layer-selected-inverse)]!',
                thumb: 'bg-[var(--cds-layer-selected-inverse)] ring-0! transition-[scale,background-color] duration-[var(--cds-duration-fast-02,110ms)] ease-[var(--cds-easing-standard-productive)] hover:scale-[1.4286] active:bg-[var(--cds-interactive)] focus-visible:bg-[var(--cds-interactive)] focus-visible:outline-2 focus-visible:outline-[color:var(--cds-focus)] focus-visible:outline-offset-2',
            },
            variants: {
                size: { xs: { thumb: 'size-3.5' }, sm: { thumb: 'size-3.5' }, md: { thumb: 'size-3.5' }, lg: { thumb: 'size-3.5' }, xl: { thumb: 'size-3.5' } },
                disabled: { true: { root: 'opacity-100', range: 'bg-[var(--cds-border-disabled)]!', thumb: 'bg-[var(--cds-border-disabled)]! hover:scale-100' } },
            },
            compoundVariants: [
                { orientation: 'horizontal', class: { track: 'h-[2px]' } },
                { orientation: 'vertical', class: { track: 'w-[2px]' } },
            ],
        },
        // styles.css animates the Carbon skeleton sweep on `animate-pulse`.
        skeleton: { base: 'rounded-none bg-[var(--cds-skeleton-background)]' },
        // Carbon tag: md is a 24px pill, sm an 18px one, both in label-01 type.
        badge: {
            slots: {
                base: 'rounded-full! font-normal text-[12px] leading-4 tracking-[0.32px] ring-0',
                label: 'leading-4',
            },
            variants: {
                size: {
                    xs: { base: 'h-[18px] px-2 py-0 text-[12px]/4' },
                    sm: { base: 'h-[18px] px-2 py-0 text-[12px]/4' },
                    md: { base: 'min-h-[24px] px-2 py-0 text-[12px]/4' },
                    lg: { base: 'min-h-[32px] px-3 py-0 text-[14px]/4', leadingIcon: 'size-4', trailingIcon: 'size-4' },
                },
            },
            compoundVariants: statusColors.flatMap((color) => [
                { color, variant: ['solid', 'soft', 'subtle'], class: `ring-0 ${tagFill[color]}` },
                // Outline tag: 1px $background-inverse edge, $text-primary label.
                { color, variant: 'outline', class: 'ring-1 ring-inset ring-[color:var(--cds-background-inverse)] bg-[var(--cds-background)] text-[color:var(--cds-text-primary)]' },
            ]),
        },
        textarea: {
            slots: {
                base: `${carbonField} ${invalidGlyph} aria-invalid:bg-[position:right_16px_top_12px] aria-invalid:pe-10!`,
            },
            variants: { variant: { modal: modalField }, size: { sm: { base: 'px-4 py-[11px]' }, md: { base: 'px-4 py-[11px]' }, lg: { base: 'px-4 py-[11px]' } } },
        },
        selectMenu: {
            slots: {
                base: `min-h-[40px] ${carbonField} max-md:min-h-[40px]!`,
                content: carbonListbox,
                group: 'p-0',
                // SelectMenu applies this slot to UInput's wrapper, not its input.
                input: 'border-0 rounded-none! focus:outline-none! focus-visible:outline-none! max-lg:text-[16px]! [&_input]:rounded-none! [&_input]:border-0! [&_input]:border-b! [&_input]:border-b-[color:var(--cds-border-subtle-01)]! [&_input]:bg-transparent! [&_input]:shadow-none! [&_input]:ring-0!',
                arrow: 'h-4 w-4',
                item: carbonOption,
                trailingIcon: 'size-4 text-[var(--cds-icon-primary)] group-disabled:text-[var(--cds-icon-disabled)]',
                itemTrailingIcon: 'shrink-0 size-4 text-[var(--cds-icon-primary)]',
            },
            variants: { size: fieldSizes },
        },
        // Carbon progress bar: 8px $layer-accent track, $interactive fill.
        progress: {
            slots: {
                base: 'rounded-none! bg-[var(--cds-layer-accent-01)]',
                indicator: 'rounded-none! bg-[var(--cds-interactive)]',
            },
        },
        separator: {
            slots: {
                border: 'border-[var(--cds-border-subtle-01)]',
            },
        },
        kbd: {
            base: 'rounded-[2px]! font-mono font-normal text-[12px] ring-0! border-0 bg-[var(--cds-layer-accent-01)]! text-[color:var(--cds-text-secondary)]!',
            variants: {
                size: {
                    sm: 'h-4 min-w-4 px-1 text-[12px]',
                    md: 'h-5 min-w-5 px-1 text-[12px]',
                    lg: 'h-6 min-w-6 px-1.5 text-[12px]',
                },
            },
        },
        avatar: {
            slots: {
                root: 'bg-[var(--cds-layer-accent-01)]',
            },
        },
    },
});
