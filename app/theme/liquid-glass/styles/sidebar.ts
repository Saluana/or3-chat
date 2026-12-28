import { sidebarButtons, sidebarRules } from '../../_shared/sidebar-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

// Rail buttons: --liquid-glass-control-rail hit areas with 22px muted icons on a medium-radius square.
// Only hover (darker) and the selected item get a soft neutral fill.
const railButtonClass =
    'h-[var(--liquid-glass-control-rail,40px)] w-[var(--liquid-glass-control-rail,40px)] shrink-0 flex items-center justify-center p-0! border-0! rounded-[var(--md-border-radius)]! transition-colors duration-[var(--app-motion-duration-fast,150ms)] focus-visible:outline-[length:var(--app-focus-ring-width,2px)]! focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))]! focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]! max-md:min-h-[40px]! max-md:min-w-[40px]!';

const buttons = sidebarButtons(railButtonClass);
export const sidebarOverrides = {
    ...buttons,
    'div#sidebar.header:collapsed': {
        class: 'w-[56px]!',
    },

    'input#sidebar.search': {
        ui: {
            leadingIcon: 'size-4 text-[var(--liquid-glass-sb-icon)]!',
            base: 'border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface)] hover:bg-[var(--md-surface)] ring-0! focus:ring-2 focus:ring-[color:var(--md-primary)]/10 text-[14px]! h-[var(--liquid-glass-control-rail,40px)]! shadow-[var(--app-elevation-low)] max-md:min-h-[40px]! max-md:text-[16px]!',
        },
    },
    // Rail "+" (opens the create menu): subtly blue, matching the Chats icon tint.
    // Dark surfaces need a stronger mix for the same visible tint.
    'button#sidebar.new-chat': {
        ...buttons['button#sidebar.new-chat'],
        class: `${railButtonClass} bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_10%,var(--md-surface))]! text-[var(--liquid-glass-brand-accent)]! hover:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_16%,var(--md-surface))]! active:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_22%,var(--md-surface))]! dark:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_22%,var(--md-surface))]! dark:hover:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_30%,var(--md-surface))]! dark:active:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_36%,var(--md-surface))]!`,
    },
};

export const sidebarCssSelectors = selectorStyles({
    ...sidebarRules(),
    /* Expanded: hairline against main content (collapsed keeps rail-only edge) */
    '#sidebar-container-outer:has(#top-header[data-sidebar-state="expanded"])': {
        boxSizing: 'border-box',
    },
    // The header and panel are clear: the glass slab behind them is the sidebar's surface.
    '#top-header': {
        backgroundColor: 'transparent',
        borderBottom: 'none',
    },
    '#top-header[data-sidebar-state="collapsed"]': {
        boxSizing: 'border-box',
    },
    '#nav-content-container': {
        backgroundColor: 'transparent',
    },
    '.page-link-btn': {
        border: '0',
        borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        marginBottom: '0.5rem',
    },
    '.unified-sb-item': {
        borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        border: '0',
    },
    /* Soft brand blue — pairs with docs green, echoes logo #2a8fd6 */
    '.page-link-accent-chats .page-link-icon-container': {
        background:
            'color-mix(in srgb, var(--liquid-glass-brand-accent) 10%, var(--md-surface))',
        color: 'var(--liquid-glass-brand-accent)',
    },
    '#nav-top-section .iconify': {
        fontSize: '22px',
        height: '22px',
    },
    // Always-visible 56px icon rail (expanded SideBar AND collapsed layout).
    // Do NOT set width:100% — that collapses the expanded panel.
    // The collapsed layout renders the rail with this id; the expanded one
    // renders it as #sidebar-content-collapsed (below).
    // 56px: the collapsed sidebar is 64px and the glass slab is inset 8px from the window.
    '#nav-collapsed-container': {
        minWidth: '56px !important',
        maxWidth: '56px !important',
        alignItems: 'center',
        backdropFilter: 'none',
    },
    // SideBar passes this id to the rail root, so rail-wide rules belong here.
    '#sidebar-content-collapsed': {
        minWidth: '56px !important',
        maxWidth: '56px !important',
        borderRight: '0.5px solid var(--lg-ink-soft)',
        boxSizing: 'border-box',
    },
    // Full rail width so bottom icons share the top icons' center line.
    '.bottomnav-root': {
        width: '100% !important',
        borderTop: 'none',
        gap: '8px !important',
    },
    '#nav-footer-section': {
        alignItems: 'center',
        paddingRight: '0',
    },
    /* Mobile bottom nav bar — hairline top edge, soft FAB shadow */
    '#mobile-bottom-nav': {
        borderTop:
            '1px solid color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
});
