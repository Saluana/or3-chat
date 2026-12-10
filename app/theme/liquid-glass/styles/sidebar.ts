import { selectorStyles } from '../../_shared/selector-styles';

const SidebarPopoverButtonConfig = {
    class: 'justify-start font-normal !normal-case border-0 max-md:min-h-[40px]! max-md:text-[16px]!',
    variant: 'ghost',
    size: 'sm',
    ui: {
        base: 'text-[14px]! max-md:text-[16px]!',
    },
};

// Rail buttons: --liquid-glass-control-rail hit areas with 22px muted icons on a medium-radius square.
// Only hover (darker) and the selected item get a soft neutral fill.
const RailButtonClass =
    'h-[var(--liquid-glass-control-rail,40px)] w-[var(--liquid-glass-control-rail,40px)] shrink-0 flex items-center justify-center p-0! border-0! rounded-[var(--md-border-radius)]! transition-colors duration-[var(--app-motion-duration-fast,150ms)] focus-visible:outline-[length:var(--app-focus-ring-width,2px)]! focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))]! focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]! max-md:min-h-[40px]! max-md:min-w-[40px]!';
const SidebarRailButtonConfig = {
    variant: 'ghost',
    square: true,
    class: `${RailButtonClass} bg-transparent! text-[var(--md-on-surface-variant)]! hover:text-[var(--md-on-surface)]! hover:bg-[var(--md-surface-hover)]! active:bg-[var(--md-surface-active)]!`,
    ui: { leadingIcon: 'size-[22px]' },
};

export const sidebarOverrides = {
    'div#sidebar.header:collapsed': {
        class: 'w-[56px]!',
    },
    'button[data-id="sidebar.filter"]': {
        class: 'border-0',
    },
    'button#sidebar.filter-item': SidebarPopoverButtonConfig,

    'input#sidebar.search': {
        ui: {
            leadingIcon: 'size-4 text-[var(--liquid-glass-sb-icon)]!',
            base: 'border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface)] hover:bg-[var(--md-surface)] ring-0! focus:ring-2 focus:ring-[color:var(--md-primary)]/10 text-[14px]! h-[var(--liquid-glass-control-rail,40px)]! shadow-[var(--app-elevation-low)] max-md:min-h-[40px]! max-md:text-[16px]!',
        },
    },
    'selectmenu#sidebar.project-select': {
        class: 'h-[36px] rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-0 ring-0 data-[state=open]:bg-[var(--md-surface-hover)]! w-full cursor-pointer max-md:min-h-[40px]!',
        ui: {
            base: 'text-[14px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-0! rounded-[var(--md-border-radius-large,var(--md-border-radius))] bg-[var(--md-surface)] shadow-lg text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none rounded-t-[var(--md-border-radius-large,var(--md-border-radius))]! max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
    },

    // Sidebar item buttons: ChatGPT style - clean, minimal, rounded
    'div#sidebar.project-group-container': {
        class: 'text-[14px] font-normal border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-transparent text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)]',
    },
    // Rail "+" (opens the create menu): subtly blue, matching the Chats icon tint.
    // Dark surfaces need a stronger mix for the same visible tint.
    'button#sidebar.new-chat': {
        ...SidebarRailButtonConfig,
        class: `${RailButtonClass} bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_10%,var(--md-surface))]! text-[var(--liquid-glass-brand-accent)]! hover:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_16%,var(--md-surface))]! active:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_22%,var(--md-surface))]! dark:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_22%,var(--md-surface))]! dark:hover:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_30%,var(--md-surface))]! dark:active:bg-[color-mix(in_srgb,var(--liquid-glass-brand-accent)_36%,var(--md-surface))]!`,
    },

    // Row "more" menu: same gray as row icons, darker when hovered or open.
    'button#sidebar.unified-item.trigger': {
        class: 'text-[var(--md-on-surface-variant)]! hover:text-[var(--md-on-surface)]! hover:bg-[var(--md-surface-active)]! data-[state=open]:text-[var(--md-on-surface)]!',
    },
    'button#sidebar.thread-rename': SidebarPopoverButtonConfig,
    'button#sidebar.thread-add-to-project': SidebarPopoverButtonConfig,
    'button#sidebar.thread-delete': SidebarPopoverButtonConfig,
    'button#sidebar.thread-extra-action': SidebarPopoverButtonConfig,
    'button#sidebar.document-rename': SidebarPopoverButtonConfig,
    'button#sidebar.document-add-to-project': SidebarPopoverButtonConfig,
    'button#sidebar.document-delete': SidebarPopoverButtonConfig,
    'button#sidebar.document-extra-action': SidebarPopoverButtonConfig,
    'button#sidebar.project-rename': SidebarPopoverButtonConfig,
    'button#sidebar.project-delete': SidebarPopoverButtonConfig,
    'button#sidebar.project-extra-action': SidebarPopoverButtonConfig,

    /* --- Bottom nav buttons: clean, borderless --- */
    'button#sidebar.bottom-nav.info': SidebarRailButtonConfig,
    'button#sidebar.bottom-nav.connect': SidebarRailButtonConfig,
    'button#sidebar.bottom-nav.auth': SidebarRailButtonConfig,
    // On desktop the toggle sits in the rail's top slot, so it matches the rail buttons.
    'button#sidebar.toggle': SidebarRailButtonConfig,

    'button#sidebar.bottom-nav.activity': SidebarPopoverButtonConfig,
    'button#sidebar.bottom-nav.credits': SidebarPopoverButtonConfig,

    /* --- Notification panel --- */
    'button#notifications.mark-all-read': {
        class: 'w-fit border-0',
        size: 'xs',
    },
    'button#notifications.clear-all': {
        size: 'xs',
        class: 'border-0',
    },
    'button#notifications.clear.cancel': {
        class: 'w-fit border-0',
        size: 'xs',
        ui: {
            base: 'px-[10px]! min-w-0!',
        },
    },
    'button#notifications.clear.confirm': {
        class: 'w-fit border-0',
        size: 'xs',
        ui: {
            base: 'px-[10px]! min-w-0!',
        },
    },

    /* --- Mobile bottom nav bar (replaces rail on small screens) --- */
    'button#sidebar.mobile-nav.item': {
        class: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))] text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-hover)] hover:text-[var(--md-on-surface)] active:bg-[var(--md-surface-active)]',
    },
    'button#sidebar.mobile-nav.item:active': {
        class: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface-hover)] text-[var(--md-primary)] hover:bg-[var(--md-surface-active)] hover:text-[var(--md-primary)]',
    },
    'button#sidebar.mobile-nav.create-item': {
        class: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-0 max-md:min-h-[40px]! max-md:text-[16px]!',
    },

    /* --- Collapsed sidebar --- */
    'button#sidebar.collapsed-page': {
        ...SidebarRailButtonConfig,
        ui: {
            base: 'ring-0! shadow-none!',
            leadingIcon: 'size-[22px]',
        },
    },
    'button#sidebar.collapsed-page:active': {
        class: 'bg-[var(--md-surface-active)]! hover:bg-[var(--md-surface-active)]! text-[var(--md-on-surface)]!',
    },
};

export const sidebarCssSelectors = selectorStyles({
    // Soft rail + white content panel
    '#sidebar-container-outer': {
        borderRight: 'none',
        backgroundColor: 'var(--md-surface)',
    },
    /* Expanded: hairline against main content (collapsed keeps rail-only edge) */
    '#sidebar-container-outer:has(#top-header[data-sidebar-state="expanded"])': {
        borderRight:
            'var(--md-border-width-subtle, var(--md-border-width)) solid color-mix(in srgb, var(--md-border-color) 70%, transparent)',
        boxSizing: 'border-box',
    },
    '.sidenav-header-separator': {
        borderBottom: 'none',
    },
    '.hud-button': {
        background: 'transparent',
        border: 'none',
        borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        boxShadow: 'none',
    },
    // The header and panel are clear: the glass slab behind them is the sidebar's surface.
    '#top-header': {
        backgroundColor: 'transparent',
        borderBottom: 'none',
    },
    '#top-header[data-sidebar-state="collapsed"]': {
        backgroundColor: 'var(--liquid-glass-rail-bg)',
        borderBottom: 'none',
        width: '56px',
        boxSizing: 'border-box',
    },
    '#nav-content-container': {
        backgroundColor: 'transparent',
    },
    // Same voice as the time-group labels: caption size, sentence case.
    '.sidebar-section-heading': {
        fontSize: '12px',
        fontWeight: '500',
        textTransform: 'none',
        letterSpacing: 'normal',
        color: 'var(--md-on-surface-variant)',
    },
    '.page-link-btn': {
        border: '0',
        boxShadow: 'none',
        borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        minHeight: '56px',
        marginBottom: '0.5rem',
    },
    '.unified-sb-item': {
        borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        marginInline: '0',
        border: '0',
    },
    '.unified-sb-item-active': {
        background:
            'color-mix(in srgb, var(--md-primary) 8%, var(--md-surface))',
    },
    '.sb-group-header-label': {
        fontSize: '12px',
        fontWeight: '500',
        letterSpacing: 'normal',
        textTransform: 'none',
    },
    '.time-group-header .sb-group-header-label': {
        color: 'color-mix(in srgb, var(--md-on-surface-variant) 85%, transparent)',
    },
    '.time-group-header': {
        marginBottom: '0.25rem',
    },
    /* Soft brand blue — pairs with docs green, echoes logo #2a8fd6 */
    '.page-link-accent-chats .page-link-icon-container': {
        background:
            'color-mix(in srgb, var(--liquid-glass-brand-accent) 10%, var(--md-surface))',
        color: 'var(--liquid-glass-brand-accent)',
    },
    '#nav-top-section .iconify': {
        fontSize: '22px',
        width: '22px',
        height: '22px',
    },
    '#nav-top-section .app-icon:has(> .iconify)': { width: '22px', height: '22px' },
    '.bottomnav-root .iconify': {
        fontSize: '22px !important',
        width: '22px',
        height: '22px',
    },
    // The filled OpenRouter mark reads heavier than linear icons, so it sits a size down.
    '.bottomnav-root [data-connection-state] svg': { width: '20px', height: '20px' },
    // Always-visible 56px icon rail (expanded SideBar AND collapsed layout).
    // Do NOT set width:100% — that collapses the expanded panel.
    // The collapsed layout renders the rail with this id; the expanded one
    // renders it as #sidebar-content-collapsed (below).
    // 56px: the collapsed sidebar is 64px and the glass slab is inset 8px from the window.
    '#nav-collapsed-container': {
        minWidth: '56px !important',
        maxWidth: '56px !important',
        width: '56px !important',
        backgroundColor: 'var(--liquid-glass-rail-bg)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        boxSizing: 'border-box',
        backdropFilter: 'none',
    },
    // SideBar passes this id to the rail root, so rail-wide rules belong here.
    '#sidebar-content-collapsed': {
        width: '56px !important',
        minWidth: '56px !important',
        maxWidth: '56px !important',
        backgroundColor: 'var(--liquid-glass-rail-bg)',
        borderRight: '0.5px solid var(--lg-ink-soft)',
        boxSizing: 'border-box',
    },
    // Full rail width so bottom icons share the top icons' center line.
    '.bottomnav-root': {
        width: '100% !important',
        borderTop: 'none',
        paddingBottom: 'calc(12px + env(safe-area-inset-bottom))',
        paddingTop: '12px',
        gap: '8px !important',
    },
    // A short divider under "+" separates creating from navigating, with 8px either side.
    '#nav-pages-section': {
        borderTop: 'none',
        alignItems: 'center',
        position: 'relative',
        paddingTop: '9px',
    },
    '#nav-pages-section::before': {
        content: '""',
        position: 'absolute',
        top: '0',
        left: '50%',
        width: '24px',
        height: '1px',
        transform: 'translateX(-50%)',
        background: 'color-mix(in srgb, var(--md-on-surface) 12%, transparent)',
    },
    '#nav-top-section': {
        alignItems: 'center',
        paddingLeft: '0',
        paddingRight: '0',
        width: '100%',
        scrollbarWidth: 'none',
    },
    '#nav-top-section .new-chat-wrapper': {
        paddingRight: '0',
        justifyContent: 'center',
    },
    '.sb-empty-state button': {
        fontSize: '12px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
    },
    '.bottomnav-root .sidebar-rail-caption': { display: 'none' },
    '.bottomnav-root .sb-bottom-border': { display: 'none' },
    '.bottomnav-root [data-connection-state]': {
        position: 'relative',
    },
    '.bottomnav-root .sidebar-connection-status-bar': { display: 'none' },
    '.bottomnav-root [data-connection-state="connected"] .sidebar-connection-status-bar': {
        display: 'block',
        position: 'absolute',
        right: '5px',
        bottom: '5px',
        width: '5px',
        height: '5px',
        borderRadius: '50%',
        boxShadow: '0 0 0 2px var(--md-surface)',
    },
    '#nav-footer-section': {
        alignItems: 'center',
        paddingLeft: '0',
        paddingRight: '0',
    },
    /* Mobile bottom nav bar — hairline top edge, soft FAB shadow */
    '#mobile-bottom-nav': {
        backgroundColor: 'var(--md-surface)',
        borderTop:
            '1px solid color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
    '#mobile-bottom-nav .mobile-nav-create-fab': {
        boxShadow: '0 6px 16px rgb(0 0 0 / 0.12), 0 1px 4px rgb(0 0 0 / 0.08)',
    },
});
