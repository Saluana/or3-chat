import { dashboardButtons } from '../../_shared/dashboard-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const dashboardOverrides = dashboardButtons({
    logout: 'z-[30] ring-0! border-0! rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-surface-container)] shadow-[var(--md-sys-elevation-level2)] text-[14px]!',
});
export const dashboardStyles = selectorStyles({
    // Same surface as the app's navigation rail (see styles/sidebar.ts); M3
    // separates surfaces by tone, not dividers.
    '#dashboard-sidebar': {
        backgroundColor: 'var(--m3-rail-bg)',
        borderRight: '0',
    },
    '.dashboard-page-scroll': {
        backgroundColor: 'var(--md-sys-color-surface) !important',
    },
    // Plugin launchers: rows of one grouped list, on the same surface as the settings lists.
    '.dashboard-plugin-icon-button': {
        border: '0',
        backgroundColor: 'var(--md-sys-color-surface)',
        color: 'var(--md-sys-color-on-surface)',
        transition: 'background-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard)',
    },
    '.dashboard-plugin-icon-button:hover': {
        backgroundColor: 'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, var(--md-sys-color-surface))',
    },
    '.dashboard-plugin-icon-button:active': {
        backgroundColor: 'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, var(--md-sys-color-surface))',
    },
    // M3 outlined card: surface, 1dp outline-variant, 12dp corners, level 0.
    '.section-card': {
        backgroundColor: 'var(--md-sys-color-surface)',
        border: '1px solid var(--md-sys-color-outline-variant) !important',
        borderRadius: 'var(--md-sys-shape-corner-medium) !important',
        padding: '16px',
        boxShadow: 'none',
        minWidth: '0',
        maxWidth: '100%',
        boxSizing: 'border-box',
    },
});
