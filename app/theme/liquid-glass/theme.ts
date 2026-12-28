/**
 * Liquid Glass Theme
 *
 * Frosted, light-bending glass over a soft blue atmosphere, after Apple's Liquid Glass.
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
    name: 'liquid-glass',
    displayName: 'Liquid Glass',
    description: 'Frosted, light-bending glass over a soft blue atmosphere',
    isDefault: false,

    borderWidthSubtle: '0px',
    borderWidth: '1px',
    borderWidthStrong: '0px',
    // Concentric tiers: controls (10) sit inside cards (22) inside panes (32-38).
    borderRadiusSmall: '10px',
    borderRadius: '14px',
    borderRadiusLarge: '22px',
    ...roundedDefaults(),
    focus: {
        ringColor: '#3291ff',
        ringOffset: '2px',
    },
    motion: {
        durationFast: '150ms',
        durationMedium: '250ms',
        durationSlow: '400ms',
        // The kit's ease-out; springs live in styles.css.
        easingStandard: 'cubic-bezier(0.23, 1, 0.32, 1)',
    },
    elevation: {
        low: '0 1px 2px rgb(16 24 40 / 0.06), 0 6px 16px -6px rgb(16 24 40 / 0.18)',
        medium: '0 16.5px 36px rgb(16 24 40 / 0.07), 0 26.4px 55.9px rgb(16 24 40 / 0.07)',
        high: '0 28px 70px rgb(16 24 40 / 0.18), 0 4px 14px rgb(16 24 40 / 0.06)',
    },
    behavior: './behavior.ts',
    stylesheets: ['~/theme/liquid-glass/styles.css'],
    componentContractVersion: 1,
    chatEmptyState: {
        heading: false,
        description: false,
        hero: { src: '/liquid-glass/pearl.svg', width: 360, height: 240 },
        accent: false,
        background: { image: '/blank-chat-background.webp', fit: 'cover', repeat: 'no-repeat' },
        layout: 'cards',
        dark: {
            hero: { src: '/liquid-glass/pearl.svg', width: 360, height: 240 },
            background: { image: '/blank-chat-bg-dark.webp', fit: 'cover', repeat: 'no-repeat', color: '#212121', opacity: 0.45 },
        },
    },
    colors: {
        primary: '#0a7aff',
        primaryTint: '#3291ff',
        primaryShade: '#0057ba',
        onPrimary: '#ffffff',
        primaryContainer: '#dcebff',
        onPrimaryContainer: '#003a80',
        primaryBorder: '#b5d3fb',
        primaryHover: '#0067db',
        primaryActive: '#0057ba',
        secondary: '#2f86d6',
        onSecondary: '#ffffff',
        secondaryContainer: '#e0eefc',
        onSecondaryContainer: '#0b3557',
        tertiary: '#5b5bd6',
        onTertiary: '#ffffff',
        tertiaryContainer: '#e7e6fb',
        onTertiaryContainer: '#24215e',
        surface: '#f5f8fc',
        surfaceHover: '#ebf1f9',
        surfaceActive: '#dfe8f4',
        onSurface: '#0d1726',
        surfaceVariant: '#edf2f9',
        onSurfaceVariant: '#4a5a70',
        inverseSurface: '#0d1726',
        inverseOnSurface: '#f5f8fc',
        surfaceContainerLowest: '#fbfcfe',
        surfaceContainerLow: '#f1f5fb',
        surfaceContainer: '#e9eff8',
        surfaceContainerHigh: '#e1e9f4',
        surfaceContainerHighest: '#d8e2ef',
        menuSurface: '#fbfcfe',
        outline: '#c3d0e0',
        outlineVariant: '#dbe4ef',
        borderColor: '#dde5f0',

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
            primary: '#4aa3ff',
            primaryTint: '#7dbcff',
            primaryShade: '#2b86e6',
            onPrimary: '#04121f',
            primaryContainer: '#13365c',
            onPrimaryContainer: '#d6ebff',
            primaryBorder: '#24507e',
            primaryHover: '#63b0ff',
            primaryActive: '#2b86e6',

            secondary: '#7cb8ec',
            onSecondary: '#04121f',
            secondaryContainer: '#1a3250',
            onSecondaryContainer: '#d6e8f8',

            tertiary: '#a5a3ff',
            onTertiary: '#120f3d',
            tertiaryContainer: '#2a2860',
            onTertiaryContainer: '#e4e3ff',

            // One navy ladder, so raised surfaces read as the same glass lit from behind.
            menuSurface: '#172033',
            surface: '#0e1524',
            surfaceHover: '#18223a',
            surfaceActive: '#1f2b46',
            onSurface: '#e8eef8',
            surfaceVariant: '#131c2e',
            onSurfaceVariant: '#9fb0c8',
            inverseSurface: '#e8eef8',
            inverseOnSurface: '#0e1524',

            surfaceContainerLowest: '#0b111d',
            surfaceContainerLow: '#121a2b',
            surfaceContainer: '#172033',
            surfaceContainerHigh: '#1c273d',
            surfaceContainerHighest: '#222e48',

            outline: '#3b4a64',
            outlineVariant: '#2a364c',
            borderColor: '#27324a',

            info: '#172033',
            infoHover: '#1c273d',
            infoActive: '#222e48',
            onInfo: '#e8eef8',
            success: '#30d158',
            warning: '#ffb340',
            error: '#ff6961',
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
                    'border-0 ring-0 rounded-full bg-[rgb(18_24_38/0.78)] text-white backdrop-blur-xl backdrop-saturate-150 shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_6px_16px_-6px_rgb(0_0_0/0.35)] h-auto min-h-[28px] px-3 py-1.5 text-[12px] leading-4 font-medium',
            },
        },
        tree: controls.tree,
        modal: {
            slots: {
                overlay: 'fixed inset-0',
                content:
                    'border-0 rounded-[32px] ring-0 fixed divide-y-0 flex flex-col focus:outline-none overflow-hidden',
                body: 'px-6 py-6',
                header: 'relative flex shrink-0 items-center justify-between gap-4 px-6 pt-6 pb-2 border-0 bg-transparent text-[var(--md-on-surface)]',
                title: 'text-[var(--md-on-surface)] font-semibold text-[20px]! leading-7',
                description: 'hidden',
                close: 'relative! top-auto! end-auto! flex items-center justify-center leading-none size-[36px] p-0 rounded-full bg-[var(--lg-clear)]! shadow-[var(--lg-rim),var(--lg-hairline)] hover:bg-[var(--lg-clear-hover)]! text-[var(--md-on-surface-variant)]!',
            },
        },
        ...controls.fields,
        popover: {
            slots: {
                content:
                    'ring-0 rounded-[22px] border-0 p-1.5',
            },
        },
        ...controls.inputs,
    },
});
