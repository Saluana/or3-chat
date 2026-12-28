/**
 * Blank Theme
 *
 * ChatGPT-inspired clean minimal theme.
 */

import { roundedControls, roundedDefaults, roundedFieldOverrides, roundedNavSelectors } from '../_shared/rounded-controls';
import { defineTheme } from '../_shared/define-theme';
import { sidebarOverrides, sidebarCssSelectors } from './styles/sidebar';
import { chatOverrides, chatCssSelectors } from './styles/chat';
import { dashboardOverrides, dashboardStyles } from './styles/dashboard';
import { documentsOverrides, documentsStyles } from './styles/documents';
import { paletteOverrides, paletteCssSelectors } from './styles/palette';
import { shellOverrides } from './styles/shell';

const controls = roundedControls();

export default defineTheme({
    name: 'blank',
    displayName: 'Blank theme',
    description: 'ChatGPT-inspired clean minimal theme',
    isDefault: false,

    borderWidthSubtle: '0px',
    borderWidth: '1px',
    borderWidthStrong: '0px',
    // Concentric tiers: controls (8) sit inside surfaces (14) with a 6px inset.
    borderRadiusSmall: '8px',
    borderRadius: '10px',
    borderRadiusLarge: '14px',
    ...roundedDefaults(),
    focus: {
        ringColor: 'var(--md-primary)',
        ringOffset: '2px',
    },
    motion: {
        durationFast: '100ms',
        durationMedium: '200ms',
        durationSlow: '200ms',
        easingStandard: 'cubic-bezier(0, 0, 0.2, 1)',
    },
    elevation: {
        low: '0 1px 3px rgb(0 0 0 / 0.05)',
        medium: '0 2px 8px rgb(0 0 0 / 0.08)',
        high: '0 20px 64px rgb(15 23 42 / 0.16)',
    },
    stylesheets: ['~/theme/blank/styles.css'],
    componentContractVersion: 1,
    chatEmptyState: {
        heading: false,
        description: false,
        hero: { src: '/bird-on-cloud.webp', width: 1536, height: 1024 },
        accent: false,
        background: { image: '/blank-chat-background.webp', fit: 'cover', repeat: 'no-repeat' },
        layout: 'cards',
        dark: {
            hero: { src: '/bird-on-cloud-dark.webp', width: 1536, height: 1024 },
            background: { image: '/blank-chat-bg-dark.webp', fit: 'cover', repeat: 'no-repeat', color: '#212121', opacity: 0.45 },
        },
    },
    colors: {
        // Primary: near-black like ChatGPT
        primary: '#0d0d0d',
        primaryTint: '#333333',
        primaryShade: '#000000',
        onPrimary: '#ffffff',
        primaryContainer: '#f0f0f0',
        onPrimaryContainer: '#0d0d0d',
        primaryBorder: '#e5e5e5',
        primaryHover: '#1a1a1a',
        primaryActive: '#000000',

        // Secondary: muted gray
        secondary: '#8f8f8f',
        onSecondary: '#ffffff',
        secondaryContainer: '#f0f0f0',
        onSecondaryContainer: '#333333',

        // Tertiary
        tertiary: '#0d0d0d',
        onTertiary: '#ffffff',
        tertiaryContainer: '#e8e8e8',
        onTertiaryContainer: '#1a1a1a',

        // Surface: white base, light gray variants
        surface: '#ffffff',
        surfaceHover: '#f5f5f5',
        surfaceActive: '#ececec',
        onSurface: '#0d0d0d',
        surfaceVariant: '#f9f9f9',
        onSurfaceVariant: '#666666',
        inverseSurface: '#0d0d0d',
        inverseOnSurface: '#ffffff',

        // Neutral container ladder (replaces the blue-tinted global Material
        // ladder at the same lightness, so cards and table headers stay gray).
        surfaceContainerLowest: '#ffffff',
        surfaceContainerLow: '#f3f3f3',
        surfaceContainer: '#ededed',
        surfaceContainerHigh: '#e8e8e8',
        surfaceContainerHighest: '#e2e2e2',

        // Outline & borders
        outline: '#d9d9d9',
        outlineVariant: '#c6c6c6',
        borderColor: '#e5e5e5',

        // Semantic
        success: '#10a37f',
        warning: '#f59e0b',
        error: '#ef4444',
        errorHover: '#dc2626',
        errorActive: '#b91c1c',
        info: '#f7f7f8',
        infoHover: '#ececed',
        infoActive: '#e3e3e4',
        onInfo: '#0d0d0d',

        dark: {
            primary: '#ffffff',
            primaryTint: '#e0e0e0',
            primaryShade: '#cccccc',
            onPrimary: '#0d0d0d',
            primaryContainer: '#2f2f2f',
            onPrimaryContainer: '#e0e0e0',
            primaryBorder: '#424242',
            primaryHover: '#e0e0e0',
            primaryActive: '#cccccc',

            secondary: '#9e9e9e',
            onSecondary: '#0d0d0d',
            secondaryContainer: '#424242',
            onSecondaryContainer: '#e0e0e0',

            tertiary: '#ffffff',
            onTertiary: '#0d0d0d',
            tertiaryContainer: '#424242',
            onTertiaryContainer: '#e0e0e0',

            surface: '#212121',
            surfaceHover: '#2f2f2f',
            surfaceActive: '#383838',
            onSurface: '#ececec',
            surfaceVariant: '#171717',
            onSurfaceVariant: '#b0b0b0',
            inverseSurface: '#ececec',
            inverseOnSurface: '#212121',

            // Neutral charcoal ladder so raised prompts/cards match the
            // sidebar and content surfaces (not the global navy-black).
            surfaceContainerLowest: '#1c1c1c',
            surfaceContainerLow: '#2a2a2a',
            surfaceContainer: '#2f2f2f',
            surfaceContainerHigh: '#333333',
            surfaceContainerHighest: '#383838',

            outline: '#555555',
            outlineVariant: '#474747',
            borderColor: '#424242',

            info: '#2f2f2f',
            infoHover: '#383838',
            infoActive: '#424242',
            onInfo: '#e0e0e0',
            success: '#10a37f',
            warning: '#f59e0b',
            error: '#ef4444',
        },
    },

    overrides: {
        ...roundedFieldOverrides(),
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
        ...roundedNavSelectors(),
    },
    ui: {
        tooltip: {
            slots: {
                content:
                    'border-0 ring-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-on-surface)] text-[var(--md-surface)] shadow-[var(--app-elevation-medium,0_2px_8px_rgba(0,0,0,0.08))] h-auto min-h-[28px] px-2.5 py-1.5 text-[12px] leading-4 font-medium',
            },
        },
        tree: controls.tree,
        modal: {
            slots: {
                overlay:
                    'fixed inset-0 bg-black/30',
                content:
                    'border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] rounded-[var(--md-border-radius-large,var(--md-border-radius))] ring-0 fixed divide-y-0 flex flex-col focus:outline-none shadow-[var(--app-elevation-high,0_12px_28px_rgba(0,0,0,0.12))] overflow-hidden bg-[var(--md-surface)]',
                body: 'px-6 py-6',
                header: 'relative flex shrink-0 items-center justify-between gap-4 px-6 py-5 border-b-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-surface)] text-[var(--md-on-surface)]',
                title: 'text-[var(--md-on-surface)] font-semibold text-[20px]! leading-7',
                description: 'hidden',
                close: 'relative! top-auto! end-auto! flex items-center justify-center leading-none size-[44px] p-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-transparent! hover:bg-[var(--md-surface-hover)]! text-[var(--md-on-surface-variant)]!',
            },
        },
        ...controls.fields,
        popover: {
            slots: {
                content:
                    'bg-[var(--md-surface)] ring-0 rounded-[var(--md-border-radius-large,var(--md-border-radius))] border-[length:var(--md-border-width)] border-[rgba(0,0,0,0.08)] dark:border-[rgba(255,255,255,0.08)] shadow-[var(--app-elevation-medium,0_2px_8px_rgba(0,0,0,0.08))] p-1.5',
            },
        },
        ...controls.inputs,
    },
});
