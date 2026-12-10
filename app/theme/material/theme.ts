/**
 * Material Theme
 *
 * Google's Material Design 3 system: an OR3 logo-inspired tonal palette, Roboto type scale, M3 shape scale, emphasized motion,
 * tonal elevation levels, state layers and Material Symbols icons.
 *
 * Every visual decision consumes the spec's system tokens
 * (`--md-sys-color-*`, `--md-sys-typescale-*`, `--md-sys-shape-corner-*`,
 * `--md-sys-motion-*`, `--md-sys-elevation-level*`, `--md-sys-state-*`)
 * declared in `styles.css`. The color tokens read the app-level `--md-*`
 * variables below, so Theme Studio customizations flow through every
 * component.
 *
 * Forked from the Blank theme; Blank's layout fixes and mobile scale are kept,
 * its ChatGPT visual language is replaced.
 */

import { defineTheme } from '../_shared/define-theme';
import { sidebarOverrides, sidebarCssSelectors } from './styles/sidebar';
import { chatOverrides, chatCssSelectors } from './styles/chat';
import { dashboardOverrides, dashboardStyles } from './styles/dashboard';
import { documentsOverrides, documentsStyles } from './styles/documents';
import { paletteOverrides, paletteCssSelectors } from './styles/palette';
import { shellOverrides } from './styles/shell';
import { m3SwitchRecipe } from './styles/switch';

// M3 text fields keep a 16px horizontal inset (12px beside an icon).
const fieldInset = { base: 'px-4', leading: 'ps-3', trailing: 'pe-3' };
const fieldSizes = { sm: fieldInset, md: fieldInset };

// Shared M3 recipes, written once and reused by several Nuxt UI components.
const outlinedField =
    'rounded-[var(--md-sys-shape-corner-extra-small)] border border-[color:var(--md-sys-color-outline)] bg-transparent text-[var(--md-sys-color-on-surface)] ring-0! hover:border-[color:var(--md-sys-color-on-surface)] focus:outline-none! focus-visible:outline-none! focus:border-[color:var(--md-sys-color-primary)] focus:shadow-[inset_0_0_0_1px_var(--md-sys-color-primary)] placeholder:text-[var(--md-sys-color-on-surface-variant)] transition-[border-color,box-shadow] duration-[var(--md-sys-motion-duration-short4)] ease-[var(--md-sys-motion-easing-standard)] max-lg:text-[16px]!';
// The host's filled dialog field, drawn as the same outlined field used elsewhere.
const modalField = 'bg-transparent! border-[color:var(--md-sys-color-outline)]!';
const menuContainer =
    'rounded-[var(--md-sys-shape-corner-extra-small)] border-0 ring-0! bg-[var(--md-sys-color-surface-container)] text-[var(--md-sys-color-on-surface)] shadow-[var(--md-sys-elevation-level2)] py-2';
const menuItem =
    'min-h-12 items-center px-3! rounded-none text-[length:var(--md-sys-typescale-label-large-size)] leading-[var(--md-sys-typescale-label-large-line-height)] tracking-[var(--md-sys-typescale-label-large-tracking)] font-[var(--md-sys-typescale-label-large-weight)] data-highlighted:before:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] data-highlighted:before:rounded-none max-md:text-[16px]!';

export default defineTheme({
    name: 'material',
    displayName: 'Material',
    description:
        'Google Material Design 3: dynamic color roles, Roboto type scale, tonal surfaces, state layers and Material Symbols',
    isDefault: false,

    // Dividers and outlined components use 1px; focused fields use 2px.
    borderWidthSubtle: '1px',
    borderWidth: '1px',
    borderWidthStrong: '2px',
    // M3 shape scale: small (chips, snackbars) / medium (cards) / large (sheets, FAB-L).
    borderRadiusSmall: '8px',
    borderRadius: '12px',
    borderRadiusLarge: '16px',
    // md.sys.shape.corner.full: chips, badges and pill buttons.
    borderRadiusPill: '9999px',
    density: {
        // M3 chips 32, buttons and icon buttons 40, list items and text fields 56.
        controlHeightSmall: '32px',
        controlHeightMedium: '40px',
        controlHeightLarge: '56px',
        spaceControl: '8px',
        spaceSection: '24px',
    },
    focus: {
        ringColor: 'var(--md-primary)',
        dark: { ringColor: 'var(--md-secondary)' },
        ringOffset: '2px',
    },
    motion: {
        // md.sys.motion.duration.short4 / medium2 / long2 with the standard easing.
        durationFast: '200ms',
        durationMedium: '300ms',
        durationSlow: '500ms',
        easingStandard: 'cubic-bezier(0.2, 0, 0, 1)',
        // md.sys.motion.easing.emphasized(-decelerate / -accelerate).
        easingEntrance: 'cubic-bezier(0.05, 0.7, 0.1, 1)',
        easingExit: 'cubic-bezier(0.3, 0, 0.8, 0.15)',
        easingEmphasized: 'cubic-bezier(0.2, 0, 0, 1)',
    },
    elevation: {
        // md.sys.elevation.level1 / level2 / level3 shadows.
        low: '0 1px 2px 0 rgb(0 0 0 / 0.3), 0 1px 3px 1px rgb(0 0 0 / 0.15)',
        medium: '0 1px 2px 0 rgb(0 0 0 / 0.3), 0 2px 6px 2px rgb(0 0 0 / 0.15)',
        high: '0 1px 3px 0 rgb(0 0 0 / 0.3), 0 4px 8px 3px rgb(0 0 0 / 0.15)',
    },
    typography: {
        // md.sys.typescale.*: emitted as --app-type-<role>-*; styles.css aliases them as --md-sys-typescale-*.
        displayLarge: { fontSize: '57px', lineHeight: '64px', letterSpacing: '-0.25px' },
        displayMedium: { fontSize: '45px', lineHeight: '52px' },
        displaySmall: { fontSize: '36px', lineHeight: '44px' },
        headlineLarge: { fontSize: '32px', lineHeight: '40px' },
        headlineMedium: { fontSize: '28px', lineHeight: '36px' },
        headlineSmall: { fontSize: '24px', lineHeight: '32px' },
        titleLarge: { fontSize: '22px', lineHeight: '28px' },
        titleMedium: { fontSize: '16px', lineHeight: '24px', fontWeight: 500, letterSpacing: '0.15px' },
        titleSmall: { fontSize: '14px', lineHeight: '20px', fontWeight: 500, letterSpacing: '0.1px' },
        bodyLarge: { fontSize: '16px', lineHeight: '24px', letterSpacing: '0.5px' },
        bodyMedium: { fontSize: '14px', lineHeight: '20px', letterSpacing: '0.25px' },
        bodySmall: { fontSize: '12px', lineHeight: '16px', letterSpacing: '0.4px' },
        labelLarge: { fontSize: '14px', lineHeight: '20px', fontWeight: 500, letterSpacing: '0.1px' },
        labelMedium: { fontSize: '12px', lineHeight: '16px', fontWeight: 500, letterSpacing: '0.5px' },
        labelSmall: { fontSize: '11px', lineHeight: '16px', fontWeight: 500, letterSpacing: '0.5px' },
    },
    stylesheets: ['~/theme/material/styles.css'],
    customComponents: {
        'chat-input': './components/ChatInput.vue',
    },
    // Pointer-origin ripple (see behavior.ts and "State layers and ripple" in styles.css).
    behavior: './behavior.ts',
    componentContractVersion: 1,
    // No brand art: M3's empty state is type and tonal cards on the surface.
    chatEmptyState: {
        heading: 'What can I help with?',
        description: false,
        hero: false,
        accent: false,
        background: false,
        layout: 'cards',
    },
    colors: {
        // OR3 wordmark blue, muted steel blue, and a cyan accent from the gem.
        primary: '#0875BC',
        onPrimary: '#FFFFFF',
        primaryContainer: '#DCEEFF',
        onPrimaryContainer: '#064F7B',
        // State layers: on-primary at 8% (hover) / 10% (pressed). They reference
        // the role tokens, so they follow Theme Studio edits and the dark palette.
        primaryHover: 'color-mix(in srgb, var(--md-on-primary) 8%, var(--md-primary))',
        primaryActive: 'color-mix(in srgb, var(--md-on-primary) 10%, var(--md-primary))',
        primaryBorder: '#BFC8D1',
        inversePrimary: '#9CCBFF',

        secondary: '#2E6F9F',
        onSecondary: '#FFFFFF',
        secondaryContainer: '#E1EFF9',
        onSecondaryContainer: '#244F73',

        tertiary: '#007EAA',
        onTertiary: '#FFFFFF',
        tertiaryContainer: '#CFF2FF',
        onTertiaryContainer: '#004D68',

        error: '#B3261E',
        onError: '#FFFFFF',
        errorContainer: '#F9DEDC',
        onErrorContainer: '#8C1D18',
        errorHover: 'color-mix(in srgb, var(--md-on-error) 8%, var(--md-error))',
        errorActive: 'color-mix(in srgb, var(--md-on-error) 10%, var(--md-error))',

        surface: '#F7F9FC',
        onSurface: '#191C20',
        surfaceVariant: '#E3ECF4',
        onSurfaceVariant: '#435463',
        surfaceDim: '#D8DBDF',
        surfaceBright: '#F8FAFD',
        surfaceContainerLowest: '#FFFFFF',
        surfaceContainerLow: '#F1F5F9',
        surfaceContainer: '#EAF1F7',
        surfaceContainerHigh: '#E4EDF4',
        surfaceContainerHighest: '#DDE7EF',
        // on-surface state layers over surface: 8% hover, 10% pressed.
        // M3 state layers: translucent so they tint whatever container they sit on
        // (an opaque mix over the page surface read as flat gray on tinted containers).
        // on-surface-variant keeps the layer in the palette's blue-gray hue.
        surfaceHover: 'color-mix(in srgb, var(--md-on-surface-variant) 8%, transparent)',
        surfaceActive: 'color-mix(in srgb, var(--md-on-surface-variant) 10%, transparent)',
        inverseSurface: '#2E3135',
        inverseOnSurface: '#EFF2F6',
        menuSurface: '#EEF3F8',
        // md.sys.color.scrim at the 32% dialog opacity.
        dialogBackdrop: 'rgba(0, 0, 0, 0.32)',
        scrim: '#000000',
        shadow: '#000000',

        outline: '#718596',
        outlineVariant: '#C3D1DC',
        borderColor: '#C3D1DC',

        // Informational states use the cool secondary family.
        info: '#E1EFF9',
        onInfo: '#102433',
        infoHover: '#D0E5F3',
        infoActive: '#C7DEEF',
        success: '#367044',
        warning: '#806000',

        dark: {
            primary: '#9CCBFF',
            onPrimary: '#003355',
            primaryContainer: '#064F89',
            onPrimaryContainer: '#CEE5FF',
            primaryBorder: '#414951',
            inversePrimary: '#0869AD',

            secondary: '#B9CADA',
            onSecondary: '#203343',
            secondaryContainer: '#354A5B',
            onSecondaryContainer: '#D5E5F5',

            tertiary: '#7AD4E8',
            onTertiary: '#003640',
            tertiaryContainer: '#004E5C',
            onTertiaryContainer: '#A8EEFF',

            error: '#F2B8B5',
            onError: '#601410',
            errorContainer: '#8C1D18',
            onErrorContainer: '#F9DEDC',

            surface: '#111418',
            onSurface: '#E0E3E7',
            surfaceVariant: '#414951',
            onSurfaceVariant: '#BFC8D1',
            surfaceDim: '#111418',
            surfaceBright: '#373B40',
            surfaceContainerLowest: '#0C0F12',
            surfaceContainerLow: '#191C20',
            surfaceContainer: '#1D2024',
            surfaceContainerHigh: '#272A2E',
            surfaceContainerHighest: '#323539',
            inverseSurface: '#E0E3E7',
            inverseOnSurface: '#2E3135',
            menuSurface: '#1D2024',
            dialogBackdrop: 'rgba(0, 0, 0, 0.32)',

            outline: '#89929B',
            outlineVariant: '#414951',
            borderColor: '#414951',

            info: '#354A5B',
            onInfo: '#D5E5F5',
            infoHover: '#43596A',
            infoActive: '#475D6F',
            success: '#9CD67D',
            warning: '#F5BD48',
        },
    },

    backgrounds: {
        content: {
            base: { color: 'var(--md-surface)' },
        },
        sidebar: { color: 'var(--md-surface-container-low)' },
    },

    fonts: {
        // Roboto is bundled with the theme (see fonts/ and styles.css).
        sans: 'Roboto, "Roboto Flex", system-ui, -apple-system, "Segoe UI", Arial, sans-serif',
        heading:
            'Roboto, "Roboto Flex", system-ui, -apple-system, "Segoe UI", Arial, sans-serif',
        mono: '"Roboto Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
        baseSize: '16px',
        baseWeight: '400',
    },

    overrides: {
        input: {
            ui: {
                root: '',
                variants: {
                    variant: {
                        outline: outlinedField,
                    },
                    size: {
                        sm: { base: 'h-[40px] text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!' },
                        md: { base: 'h-[48px] text-[16px]! max-md:min-h-[48px]! max-md:text-[16px]!' },
                        lg: { base: 'h-[56px] text-[16px]!' },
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
                item: 'text-[14px] max-md:min-h-[48px]! max-md:text-[16px]!',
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
        // Plain tooltip: inverse surface, extra-small corners, body-small type.
        tooltip: {
            slots: {
                content:
                    'border-0 ring-0 rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-inverse-surface)] text-[var(--md-sys-color-inverse-on-surface)] shadow-none h-auto min-h-[24px] px-2 py-1 text-[length:var(--md-sys-typescale-body-small-size)] leading-[var(--md-sys-typescale-body-small-line-height)] tracking-[var(--md-sys-typescale-body-small-tracking)] font-normal',
            },
        },
        tree: {
            slots: {
                root: '',
                item: 'border-0 rounded-full mb-1 bg-transparent text-[var(--md-sys-color-on-surface-variant)]',
                link: 'h-[var(--app-control-height-large,56px)] px-4 rounded-full text-[length:var(--md-sys-typescale-label-large-size)]! font-medium hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] data-[selected]:bg-[var(--md-sys-color-secondary-container)] data-[selected]:text-[var(--md-sys-color-on-secondary-container)] max-md:min-h-[48px]! max-md:text-[16px]!',
            },
        },
        // Basic dialog: surface-container-high, extra-large corners, no dividers, emphasized headline.
        modal: {
            slots: {
                overlay: 'fixed inset-0 bg-[var(--md-sys-color-scrim)]/32',
                content:
                    'border-0 rounded-[var(--md-sys-shape-corner-extra-large)] ring-0 fixed divide-y-0 flex flex-col focus:outline-none shadow-[var(--md-sys-elevation-level3)] overflow-hidden bg-[var(--md-sys-color-surface-container-high)] text-[var(--md-sys-color-on-surface)]',
                body: 'px-6 py-4',
                header: 'relative flex shrink-0 items-center justify-between gap-4 px-6 pt-6 pb-4 border-0 bg-transparent text-[var(--md-sys-color-on-surface)]',
                title: 'text-[var(--md-sys-color-on-surface)] font-medium text-[length:var(--md-sys-typescale-headline-small-size)]! leading-[var(--md-sys-typescale-headline-small-line-height)]',
                description: 'hidden',
                footer: 'px-6 pb-6 pt-2 flex justify-end gap-2 border-0',
                close: 'relative! top-auto! end-auto! flex items-center justify-center leading-none size-[40px] p-0 rounded-full bg-transparent! text-[var(--md-sys-color-on-surface-variant)]!',
            },
        },
        button: {
            slots: {
                base: [
                    // Common buttons: full corners, label-large type, 8px icon gap.
                    'm3-button relative isolate inline-flex items-center gap-2 cursor-pointer text-start rounded-full border-0',
                    'font-[var(--md-sys-typescale-label-large-weight)] tracking-[var(--md-sys-typescale-label-large-tracking)]',
                    'transition-[color,background-color,border-color,box-shadow,border-radius] duration-[var(--md-sys-motion-duration-short4)] ease-[var(--md-sys-motion-easing-standard)]',
                    // M3 disabled: 12% on-surface container, 38% on-surface content.
                    'disabled:cursor-not-allowed aria-disabled:cursor-not-allowed',
                    'disabled:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_12%,transparent)]! aria-disabled:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_12%,transparent)]!',
                    'disabled:text-[color-mix(in_srgb,var(--md-sys-color-on-surface)_38%,transparent)]! aria-disabled:text-[color-mix(in_srgb,var(--md-sys-color-on-surface)_38%,transparent)]!',
                    'disabled:shadow-none! aria-disabled:shadow-none! disabled:opacity-100 aria-disabled:opacity-100',
                ],
                label: 'truncate normal-case',
                leadingIcon: 'shrink-0 size-[18px]',
                leadingAvatar: 'shrink-0',
                leadingAvatarSize: '',
                trailingIcon: 'shrink-0 size-[18px]',
            },
            variants: {
                variant: {
                    // App-specific variants mapped onto M3 roles.
                    light: 'theme-btn flex items-center justify-center bg-transparent text-[var(--md-sys-color-on-surface-variant)]',
                    subtle: 'border-none! shadow-none! bg-transparent! ring-0!',
                    basic: 'border-0 shadow-none! bg-transparent text-[var(--md-sys-color-on-surface)]',
                    popover:
                        'flex items-center! justify-start! border-0 rounded-none! bg-transparent text-[var(--md-sys-color-on-surface)]',
                    ghost: 'border-0 bg-transparent',
                    // Outlined button.
                    outline:
                        'border border-[color:var(--md-sys-color-outline-variant)] ring-0! bg-transparent',
                },
                color: {
                    primary: '',
                    'inverse-primary':
                        'bg-[var(--md-sys-color-inverse-primary)] text-[var(--md-sys-color-on-primary-container)]',
                    'on-surface':
                        'bg-transparent text-[var(--md-sys-color-on-surface)]',
                    error: '',
                },
                size: {
                    // M3 Expressive XS (32) / dense (36) / baseline (40) / Medium (56→48 to fit app chrome).
                    xs: { base: 'h-[32px] px-3! text-[length:var(--md-sys-typescale-label-large-size)] max-md:min-h-[40px]! max-md:px-[16px]! max-md:text-[16px]!' },
                    sm: {
                        base: 'h-[36px] px-4! text-[length:var(--md-sys-typescale-label-large-size)] max-md:min-h-[40px]! max-md:px-[16px]! max-md:text-[16px]!',
                        leadingIcon: 'shrink-0 h-[18px] w-[18px]',
                        trailingIcon: 'shrink-0 h-[18px] w-[18px]',
                    },
                    md: { base: 'h-[var(--app-control-height-medium,40px)] px-6! text-[length:var(--md-sys-typescale-label-large-size)] max-md:min-h-[40px]! max-md:text-[16px]!' },
                    lg: { base: 'h-[48px] px-6! text-[length:var(--md-sys-typescale-title-medium-size)]' },
                    // Replaces the host's dialog size, so it restates the 40px height.
                    modal: { base: 'h-10! min-h-10! px-5! py-0! text-sm! justify-center rounded-full' },
                    'sb-square': {
                        base: 'h-[40px] w-[40px] text-[24px] max-md:min-h-[40px]! max-md:min-w-[40px]!',
                        trailingIcon: 'shrink-0 h-6 w-6',
                        leadingIcon: 'shrink-0 h-6 w-6',
                    },
                    'sb-base': {
                        base: 'bg-transparent border-0! shadow-none! text-[var(--md-sys-color-on-surface-variant)] h-[48px] rounded-full max-md:min-h-[48px]! max-md:text-[16px]!',
                        trailingIcon: 'shrink-0 h-6 w-6',
                        leadingIcon: 'shrink-0 h-6 w-6',
                    },
                },
                // Icon buttons: 40px circle, 24px glyph.
                square: {
                    true: 'px-0! aspect-square! justify-center text-center rounded-full!',
                    false: '',
                },
                fieldGroup: {
                    // Connected button group: inner corners shrink to extra-small.
                    horizontal:
                        'first:rounded-l-full! first:rounded-r-[var(--md-sys-shape-corner-extra-small)]! rounded-[var(--md-sys-shape-corner-extra-small)]! last:rounded-l-[var(--md-sys-shape-corner-extra-small)]! last:rounded-r-full!',
                    vertical:
                        'first:rounded-t-[var(--md-sys-shape-corner-large)]! first:rounded-b-[var(--md-sys-shape-corner-extra-small)]! rounded-[var(--md-sys-shape-corner-extra-small)]! last:rounded-t-[var(--md-sys-shape-corner-extra-small)]! last:rounded-b-[var(--md-sys-shape-corner-large)]!',
                },
            },
            compoundVariants: [
                // Containerless buttons stay containerless when disabled.
                {
                    variant: ['ghost', 'link', 'outline', 'light', 'basic', 'subtle', 'popover'],
                    class: 'disabled:bg-transparent! aria-disabled:bg-transparent!',
                },
                // Filled button.
                {
                    color: 'primary',
                    variant: 'solid',
                    class: 'bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] hover:bg-[var(--md-sys-color-primary)] hover:shadow-[var(--md-sys-elevation-level1)] active:bg-[var(--md-sys-color-primary)] active:shadow-none',
                },
                {
                    color: 'error',
                    variant: 'solid',
                    class: 'bg-[var(--md-sys-color-error)] text-[var(--md-sys-color-on-error)] hover:bg-[var(--md-sys-color-error)] hover:shadow-[var(--md-sys-elevation-level1)] active:bg-[var(--md-sys-color-error)]',
                },
                // Neutral solid buttons become filled tonal buttons.
                {
                    color: ['neutral', 'secondary'],
                    variant: 'solid',
                    class: 'bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)] hover:bg-[var(--md-sys-color-secondary-container)] hover:shadow-[var(--md-sys-elevation-level1)] active:bg-[var(--md-sys-color-secondary-container)]',
                },
                // Soft = filled tonal button.
                {
                    color: ['primary', 'neutral', 'secondary'],
                    variant: 'soft',
                    class: 'bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)] hover:bg-[var(--md-sys-color-secondary-container)] active:bg-[var(--md-sys-color-secondary-container)]',
                },
                {
                    color: 'error',
                    variant: 'soft',
                    class: 'bg-[var(--md-sys-color-error-container)] text-[var(--md-sys-color-on-error-container)] hover:bg-[var(--md-sys-color-error-container)] active:bg-[var(--md-sys-color-error-container)]',
                },
                // Outlined button.
                {
                    color: 'primary',
                    variant: 'outline',
                    class: 'text-[var(--md-sys-color-primary)] hover:bg-transparent active:bg-transparent',
                },
                {
                    color: ['neutral', 'secondary'],
                    variant: 'outline',
                    class: 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-transparent active:bg-transparent',
                },
                {
                    color: 'error',
                    variant: 'outline',
                    class: 'text-[var(--md-sys-color-error)] border-[color:var(--md-sys-color-error)] hover:bg-transparent active:bg-transparent',
                },
                // Text buttons and standard icon buttons.
                {
                    color: 'primary',
                    variant: ['ghost', 'link'],
                    class: 'text-[var(--md-sys-color-primary)] hover:bg-transparent active:bg-transparent',
                },
                {
                    color: ['neutral', 'secondary'],
                    variant: ['ghost', 'link'],
                    class: 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-transparent active:bg-transparent hover:text-[var(--md-sys-color-on-surface-variant)]',
                },
                {
                    color: 'error',
                    variant: ['ghost', 'link'],
                    class: 'text-[var(--md-sys-color-error)] hover:bg-transparent active:bg-transparent',
                },
                // Subtle = elevated button.
                {
                    color: ['primary', 'neutral'],
                    variant: 'subtle',
                    class: 'text-[var(--md-sys-color-primary)]',
                },
            ],
        },
        input: {
            slots: {
                base: outlinedField,
            },
            variants: {
                variant: { modal: modalField },
                leading: { true: 'ps-11!' },
                trailing: { true: 'pe-11!' },
                size: {
                    sm: { base: 'h-[40px] px-4! text-[length:var(--md-sys-typescale-body-medium-size)] max-md:min-h-[40px]! max-md:text-[16px]!', leading: 'ps-3', trailing: 'pe-3' },
                    md: { base: 'h-[48px] px-4! text-[length:var(--md-sys-typescale-body-large-size)] max-md:min-h-[48px]! max-md:text-[16px]!', leading: 'ps-3', trailing: 'pe-3' },
                },
            },
        },
        select: {
            slots: {
                base: `min-h-[40px] ${outlinedField} max-md:min-h-[48px]!`,
                content: menuContainer,
                item: menuItem,
            },
            variants: { size: fieldSizes },
        },
        // Primary tabs: 48px, primary active indicator with 3px rounded top.
        tabs: {
            slots: {
                trigger:
                    'min-h-12 text-[length:var(--md-sys-typescale-title-small-size)] font-medium tracking-[var(--md-sys-typescale-title-small-tracking)] text-[var(--md-sys-color-on-surface-variant)] data-[state=active]:text-[var(--md-sys-color-primary)] hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] max-md:min-h-[48px]! max-md:text-[16px]!',
            },
            variants: {
                variant: {
                    // Pill tabs read as an M3 segmented button group.
                    pill: {
                        list: 'rounded-full bg-transparent border border-[color:var(--md-sys-color-outline)] p-0 gap-0 overflow-hidden',
                        indicator: 'rounded-none bg-[var(--md-sys-color-secondary-container)] shadow-none inset-y-0',
                        trigger: 'rounded-none min-h-10 data-[state=active]:text-[var(--md-sys-color-on-secondary-container)] [&:not(:first-child)]:border-l border-[color:var(--md-sys-color-outline)]',
                    },
                    link: {
                        list: 'rounded-none bg-transparent border-b border-[color:var(--md-sys-color-surface-variant)]',
                        indicator: 'rounded-t-[3px] h-[3px] bg-[var(--md-sys-color-primary)] shadow-none',
                        trigger: 'rounded-none',
                    },
                },
            },
        },
        // Elevated card: surface-container-low, medium corners, level 1.
        card: {
            slots: {
                root: 'rounded-[var(--md-sys-shape-corner-medium)] border-0 bg-[var(--md-sys-color-surface-container-low)] ring-0! shadow-[var(--md-sys-elevation-level1)]',
            },
        },
        formField: {
            slots: {
                base: 'flex flex-col',
                label: 'text-[length:var(--md-sys-typescale-body-small-size)] leading-[var(--md-sys-typescale-body-small-line-height)] tracking-[var(--md-sys-typescale-body-small-tracking)] font-normal text-[var(--md-sys-color-on-surface-variant)] -mb-1 px-4 max-md:text-[14px]!',
                help: 'mt-1 text-[length:var(--md-sys-typescale-body-small-size)] leading-4 tracking-[var(--md-sys-typescale-body-small-tracking)] text-[var(--md-sys-color-on-surface-variant)] px-4! max-md:text-[13px]!',
                error: 'mt-1 text-[length:var(--md-sys-typescale-body-small-size)] text-[var(--md-sys-color-error)] px-4!',
            },
        },
        fieldGroup: {
            base: 'relative',
            variants: {
                orientation: {
                    horizontal: 'inline-flex gap-0.5',
                    vertical: 'flex flex-col gap-0.5',
                },
            },
        },
        // Snackbar: inverse surface, extra-small corners, level 3.
        toast: {
            slots: {
                root: 'border-0 ring-0 rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-inverse-surface)] text-[var(--md-sys-color-inverse-on-surface)] shadow-[var(--md-sys-elevation-level3)]',
                title: 'text-[var(--md-sys-color-inverse-on-surface)] text-[length:var(--md-sys-typescale-body-medium-size)] font-normal',
                description: 'text-[color-mix(in_srgb,var(--md-sys-color-inverse-on-surface)_80%,transparent)] text-[length:var(--md-sys-typescale-body-medium-size)]',
                icon: 'text-[var(--md-sys-color-inverse-primary)]',
                actions: '[&_button]:text-[var(--md-sys-color-inverse-primary)]!',
                close: 'inline-flex items-center justify-center leading-none h-10 w-10 p-0 rounded-full text-[var(--md-sys-color-inverse-on-surface)]! max-md:min-h-[40px]! max-md:min-w-[40px]!',
                progress: 'bg-[var(--md-sys-color-inverse-primary)]',
            },
        },
        // Menus and popovers: surface-container, extra-small corners, level 2.
        popover: {
            slots: {
                content:
                    'bg-[var(--md-sys-color-surface-container)] text-[var(--md-sys-color-on-surface)] ring-0 rounded-[var(--md-sys-shape-corner-extra-small)] border-0 shadow-[var(--md-sys-elevation-level2)] p-0 py-2',
            },
        },
        dropdownMenu: {
            slots: {
                content: menuContainer,
                item: menuItem,
                separator: 'my-2 h-px bg-[var(--md-sys-color-outline-variant)]',
            },
        },
        contextMenu: {
            slots: {
                content: menuContainer,
                item: menuItem,
            },
        },
        switch: m3SwitchRecipe(),
        checkbox: {
            slots: {
                base: 'size-[18px] rounded-[2px] ring-0 border-2 border-[color:var(--md-sys-color-on-surface-variant)] data-[state=checked]:border-[color:var(--md-sys-color-primary)] data-[state=checked]:bg-[var(--md-sys-color-primary)] data-[state=checked]:text-[var(--md-sys-color-on-primary)] data-[state=indeterminate]:border-[color:var(--md-sys-color-primary)] data-[state=indeterminate]:bg-[var(--md-sys-color-primary)] focus-visible:outline-[length:3px] focus-visible:outline-[color:var(--md-sys-color-secondary)] focus-visible:outline-offset-2',
                label: 'text-[length:var(--md-sys-typescale-body-large-size)] text-[var(--md-sys-color-on-surface)] font-normal',
            },
        },
        radioGroup: {
            slots: {
                base: 'ring-0 border-2 border-[color:var(--md-sys-color-on-surface-variant)] data-[state=checked]:border-[color:var(--md-sys-color-primary)]',
                indicator: 'after:bg-[var(--md-sys-color-primary)] bg-transparent',
            },
        },
        badge: {
            slots: {
                base: 'rounded-full font-medium',
            },
        },
        slider: {
            slots: {
                track: 'bg-[var(--md-sys-color-secondary-container)] rounded-full',
                range: 'bg-[var(--md-sys-color-primary)]',
                thumb: 'bg-[var(--md-sys-color-primary)] ring-0 w-1 rounded-full',
            },
        },
        progress: {
            slots: {
                base: 'bg-[var(--md-sys-color-secondary-container)] rounded-full',
                indicator: 'bg-[var(--md-sys-color-primary)] rounded-full',
            },
        },
        textarea: {
            slots: {
                base: outlinedField,
            },
            variants: { variant: { modal: modalField }, size: { sm: { base: 'px-4 py-3' }, md: { base: 'px-4 py-4' } } },
        },
        selectMenu: {
            slots: {
                base: `min-h-[40px] ${outlinedField} max-md:min-h-[48px]!`,
                content: menuContainer,
                // SelectMenu applies this slot to UInput's wrapper, not its input.
                input: 'border-0 rounded-none! focus:outline-none! focus-visible:outline-none! max-lg:text-[16px]! [&_input]:rounded-none! [&_input]:border-0! [&_input]:border-b! [&_input]:border-[color:var(--md-sys-color-outline-variant)]! [&_input]:bg-transparent! [&_input]:shadow-none! [&_input]:ring-0!',
                arrow: 'h-[18px] w-[18px]',
                item: menuItem,
                itemTrailingIcon: 'shrink-0 w-[18px] h-[18px] text-[var(--md-sys-color-on-surface-variant)]',
                trailingIcon: 'text-[var(--md-sys-color-on-surface-variant)]',
            },
            variants: { size: fieldSizes },
        },
    },
});
