import { dashboardButtons } from '../../_shared/dashboard-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const dashboardOverrides = {
    ...dashboardButtons({
        gallery: 'bg-[var(--cds-background-inverse)]! text-[var(--cds-text-inverse)]! hover:bg-[var(--cds-background-inverse-hover)]! flex items-center justify-center border-0 rounded-none!',
        danger: 'text-[var(--cds-button-danger-secondary)] border border-[color:var(--cds-button-danger-secondary)] hover:bg-[var(--cds-button-danger-hover)] hover:text-[var(--cds-text-on-color)] active:bg-[var(--cds-button-danger-active)] rounded-none!',
        logout: 'z-[30] ring-0! border-0! rounded-none! bg-[var(--cds-layer-01)] shadow-[0_2px_6px_var(--cds-shadow)] text-[14px]!',
    }),
    'button#dashboard.workspace.export': {
        class: 'text-[color:var(--cds-button-tertiary)]!',
    },
};
export const dashboardStyles = selectorStyles({
    // Carbon side-nav panel on $layer-01 (see the dashboard block in styles.css).
    '#dashboard-sidebar': {
        backgroundColor: 'var(--cds-layer-01)',
        borderRight: '0',
    },
    // The page, header included, sits on $background beside the side nav.
    ':is(.dashboard-main, .dashboard-page-scroll)': {
        backgroundColor: 'var(--cds-background) !important',
    },
    '.dashboard-plugin-icon-button': {
        border: '0',
        borderRadius: '0 !important',
        backgroundColor: 'var(--cds-layer-01)',
        color: 'var(--cds-icon-primary)',
    },
    '.dashboard-plugin-icon-button:hover': {
        backgroundColor: 'var(--cds-layer-hover-01)',
    },
    '.dashboard-plugin-icon-button:active': {
        backgroundColor: 'var(--cds-layer-active-01)',
    },
    // Carbon tile: $layer-01, flat, square.
    '.section-card': {
        backgroundColor: 'var(--cds-layer-01)',
        border: '0 !important',
        borderRadius: '0 !important',
        padding: '16px',
        boxShadow: 'none',
        minWidth: '0',
        maxWidth: '100%',
        boxSizing: 'border-box',
    },
});
