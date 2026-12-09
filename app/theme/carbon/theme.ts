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
import { paletteOverrides, paletteCssSelectors } from './styles/palette';
import { shellOverrides } from './styles/shell';

// Carbon fields inset text by $spacing-05 (16px); icon slots move with it.
const fieldInset = { base: 'px-4', leading: 'ps-4', trailing: 'pe-4' };
const fieldSizes = { sm: fieldInset, md: fieldInset, lg: fieldInset };

// Carbon focus: a 2px $focus border drawn inside the control (outline-offset -2px).
// The theme-wide focus tokens below already default every control to this; the
// recipe keeps it on components whose own styles would otherwise win.
const focusInset =
    'focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-focus,#0f62fe)]! focus-visible:-outline-offset-2!';

// Carbon field anatomy: $field background, 1px $border-strong bottom rule, no radius.
const carbonField = [
    'rounded-none! border-0! border-b! border-solid! border-b-[color:var(--cds-border-strong-01,#8d8d8d)]!',
    'bg-[var(--cds-field-01,#f4f4f4)]! hover:bg-[var(--cds-field-hover-01,#e8e8e8)]! text-[var(--cds-text-primary)]',
    'placeholder:text-[var(--cds-text-placeholder)] ring-0! shadow-none!',
    'focus:outline-2! focus:outline-solid! focus:outline-[color:var(--cds-focus,#0f62fe)]! focus:-outline-offset-2!',
    'focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-focus,#0f62fe)]! focus-visible:-outline-offset-2!',
    'transition-[background-color,outline] duration-[var(--cds-duration-fast-01,70ms)] ease-[var(--cds-easing-standard-productive)]',
    'text-[14px] tracking-[0.16px] max-lg:text-[16px]!',
].join(' ');

const carbonMenu =
    'rounded-none! ring-0! border-0! bg-[var(--cds-layer-01)] text-[var(--cds-text-primary)] shadow-[0_2px_6px_rgba(0,0,0,0.3)] p-0!';
const carbonMenuItem =
    'rounded-none! min-h-[40px] px-4! text-[14px] tracking-[0.16px] text-[var(--cds-text-secondary)] data-highlighted:text-[var(--cds-text-primary)] data-highlighted:before:bg-[var(--cds-layer-hover-01)] data-highlighted:before:rounded-none! max-md:min-h-[48px]! max-md:text-[16px]!';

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
        ...paletteCssSelectors,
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
        // 48px close button flush top-right, $overlay scrim.
        modal: {
            slots: {
                overlay: 'fixed inset-0 bg-[var(--cds-overlay,rgba(22,22,22,0.5))]',
                content:
                    'border-0 rounded-none! ring-0 fixed divide-y-0 flex flex-col focus:outline-none shadow-none overflow-hidden bg-[var(--cds-layer-01,#f4f4f4)]',
                body: 'px-4 pt-2 pb-8',
                header: 'relative flex shrink-0 items-start justify-between gap-4 ps-4 pe-0 pt-4 pb-2 min-h-[48px] bg-[var(--cds-layer-01,#f4f4f4)] text-[var(--cds-text-primary)] border-0',
                title: 'text-[var(--cds-text-primary)] font-normal text-[20px]! leading-[28px] tracking-normal',
                description: 'text-[14px] leading-[20px] tracking-[0.16px] text-[var(--cds-text-secondary)]',
                close: `relative! top-auto! end-auto! -mt-4 flex items-center justify-center leading-none size-[48px] p-0 rounded-none! bg-transparent! hover:bg-[var(--cds-layer-hover-01)]! text-[var(--cds-icon-primary)]! ${focusInset}`,
                footer: 'p-0 gap-0',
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
                    soft: 'border-0 bg-[var(--cds-layer-01)] hover:bg-[var(--cds-layer-hover-01)]! active:bg-[var(--cds-layer-active-01)]! text-[var(--cds-text-primary)]',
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
                    md: { base: 'h-[40px] px-[15px]! gap-2 text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!' },
                    lg: { base: 'h-[48px] px-[15px]! gap-2 text-[14px]' },
                    xl: { base: 'h-[64px] px-[15px]! gap-2 text-[14px] items-start pt-[14px]!' },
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
                { color: 'error', variant: 'outline', class: 'border-[color:var(--cds-button-danger-secondary)] text-[var(--cds-button-danger-secondary)] hover:bg-[var(--cds-button-danger-hover)]! hover:text-[var(--cds-text-on-color)]!' },
            ],
        },
        input: {
            slots: {
                base: carbonField,
                leadingIcon: 'size-4 text-[var(--cds-icon-secondary)]',
                trailingIcon: 'size-4 text-[var(--cds-icon-secondary)]',
            },
            variants: {
                leading: { true: 'ps-11!' },
                trailing: { true: 'pe-11!' },
                size: {
                    sm: { base: 'h-[32px] px-4! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-4', trailing: 'pe-4' },
                    md: { base: 'h-[40px] px-4! text-[14px] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-4', trailing: 'pe-4' },
                    lg: { base: 'h-[48px] px-4! text-[14px]', leading: 'ps-4', trailing: 'pe-4' },
                },
            },
        },
        select: {
            slots: {
                base: `min-h-[40px] ${carbonField} max-md:min-h-[40px]!`,
                content: carbonMenu,
                item: carbonMenuItem,
                trailingIcon: 'size-4 text-[var(--cds-icon-primary)]',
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
                        trigger: 'rounded-none! h-[40px] px-4',
                    },
                },
            },
        },
        // Carbon tile: $layer-01, square, flat.
        card: {
            slots: {
                root: 'rounded-none! border-0 bg-[var(--cds-layer-01)] ring-0! shadow-none!',
                header: 'p-4!',
                body: 'p-4!',
                footer: 'p-4!',
            },
        },
        formField: {
            slots: {
                base: 'flex flex-col',
                // Carbon label-01: 12/16, 0.32px tracking, $text-secondary, 8px above the field.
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
                    horizontal: 'inline-flex gap-px',
                    vertical: 'flex flex-col gap-px',
                },
            },
        },
        // Carbon toast notification: $layer-01 (low contrast), 3px status rule.
        toast: {
            slots: {
                root: 'border-0 border-s-[3px] border-[var(--cds-border-interactive)] rounded-none! shadow-[0_2px_6px_rgba(0,0,0,0.2)] bg-[var(--cds-notification-background-info)] ring-0!',
                title: 'text-[14px] leading-[18px] font-semibold tracking-[0.16px] text-[var(--cds-text-primary)]',
                description: 'text-[14px] leading-[18px] tracking-[0.16px] text-[var(--cds-text-primary)]',
                close: 'inline-flex items-center justify-center leading-none h-[48px] w-[48px] -my-2 -me-2 p-0 rounded-none! max-md:min-h-[48px]! max-md:min-w-[48px]!',
                progress: 'h-0.5 rounded-none',
            },
            variants: {
                color: {
                    success: { root: 'border-[var(--cds-support-success)] bg-[var(--cds-notification-background-success)]', icon: 'text-[var(--cds-support-success)]' },
                    error: { root: 'border-[var(--cds-support-error)] bg-[var(--cds-notification-background-error)]', icon: 'text-[var(--cds-support-error)]' },
                    warning: { root: 'border-[var(--cds-support-warning)] bg-[var(--cds-notification-background-warning)]', icon: 'text-[var(--cds-support-warning)]' },
                    info: { root: 'border-[var(--cds-support-info)] bg-[var(--cds-notification-background-info)]', icon: 'text-[var(--cds-support-info)]' },
                    primary: { root: 'border-[var(--cds-support-info)]', icon: 'text-[var(--cds-support-info)]' },
                    neutral: { root: 'border-[var(--cds-border-strong-01)] bg-[var(--cds-layer-01)]', icon: 'text-[var(--cds-icon-primary)]' },
                },
            },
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
                item: carbonMenuItem,
                separator: 'bg-[var(--cds-border-subtle-01)] my-0 mx-0',
                label: 'px-4 py-2 text-[12px] tracking-[0.32px] text-[var(--cds-text-secondary)] font-normal',
                itemLeadingIcon: 'size-4',
            },
        },
        contextMenu: {
            slots: {
                content: carbonMenu,
                item: carbonMenuItem,
                separator: 'bg-[var(--cds-border-subtle-01)] my-0 mx-0',
            },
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
                    'disabled:bg-[var(--cds-border-disabled)]!',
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
                },
            },
        },
        // Carbon checkbox: 16px, 1px $icon-primary border, filled $icon-primary when checked.
        checkbox: {
            slots: {
                base: 'rounded-[2px]! ring-0! border border-solid border-[var(--cds-icon-primary)] data-[state=checked]:bg-[var(--cds-icon-primary)]! data-[state=checked]:border-[var(--cds-icon-primary)] data-[state=indeterminate]:bg-[var(--cds-icon-primary)]! focus-visible:outline-2 focus-visible:outline-[color:var(--cds-focus)] focus-visible:outline-offset-1',
                icon: 'text-[var(--cds-icon-inverse)]!',
                label: 'text-[14px] tracking-[0.16px] font-normal text-[var(--cds-text-primary)]',
                description: 'text-[12px] tracking-[0.32px] text-[var(--cds-text-helper)]',
            },
        },
        radioGroup: {
            slots: {
                base: 'ring-0! border border-solid border-[var(--cds-icon-primary)] data-[state=checked]:border-[var(--cds-icon-primary)] data-[state=checked]:bg-transparent!',
                indicator: 'after:bg-[var(--cds-icon-primary)]! bg-transparent!',
                label: 'text-[14px] tracking-[0.16px] font-normal text-[var(--cds-text-primary)]',
            },
        },
        // Carbon tag: 24px pill, label-01 type.
        badge: {
            slots: {
                base: 'rounded-full! font-normal text-[12px] leading-4 tracking-[0.32px] px-2 min-h-[24px] ring-0!',
            },
        },
        textarea: {
            slots: {
                base: carbonField,
            },
            variants: { size: { sm: { base: 'px-4 py-[11px]' }, md: { base: 'px-4 py-[11px]' }, lg: { base: 'px-4 py-[11px]' } } },
        },
        selectMenu: {
            slots: {
                base: `min-h-[40px] ${carbonField} max-md:min-h-[40px]!`,
                content: carbonMenu,
                // SelectMenu applies this slot to UInput's wrapper, not its input.
                input: 'border-0 rounded-none! focus:outline-none! focus-visible:outline-none! max-lg:text-[16px]! [&_input]:rounded-none! [&_input]:border-0! [&_input]:border-b! [&_input]:border-b-[color:var(--cds-border-subtle-01)]! [&_input]:bg-transparent! [&_input]:shadow-none! [&_input]:ring-0!',
                arrow: 'h-4 w-4',
                item: carbonMenuItem,
                trailingIcon: 'size-4 text-[var(--cds-icon-primary)]',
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
            base: 'rounded-[2px]! font-mono text-[12px] tracking-[0.32px] bg-[var(--cds-layer-accent-01)] text-[var(--cds-text-secondary)] ring-0! border-0',
        },
        avatar: {
            slots: {
                root: 'bg-[var(--cds-layer-accent-01)]',
            },
        },
    },
});
