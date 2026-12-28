import { dashboardButtons } from '../../_shared/dashboard-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const dashboardOverrides = dashboardButtons();
export const dashboardStyles = selectorStyles({
    // Same surface as the app's icon rail (see styles/sidebar.ts).
    '#dashboard-sidebar': {
        backgroundColor: 'var(--liquid-glass-rail-bg)',
        borderRight: '1px solid color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
    '.dashboard-page-scroll': {
        backgroundColor: 'var(--md-surface) !important',
    },
    '.dashboard-plugin-icon-button': {
        borderRadius: 'var(--md-border-radius-large, var(--md-border-radius)) !important',
        color: 'var(--md-on-surface)',
    },
    '.dashboard-plugin-icon-button:hover': {
        backgroundColor: 'var(--md-surface-hover)',
    },
    '.dashboard-plugin-icon-button:active': {
        backgroundColor: 'var(--md-surface-active)',
    },
    '.section-card': {
        backgroundColor: 'var(--md-surface)',
        borderRadius: 'var(--md-border-radius-large, var(--md-border-radius)) !important',
        boxSizing: 'border-box',
    },
});
