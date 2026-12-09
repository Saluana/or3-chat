import { selectorStyles } from '../../_shared/selector-styles';

// Menu items: 48dp rows, label-large, square corners inside the menu surface.
const SidebarPopoverButtonConfig = {
    class: 'justify-start font-medium !normal-case border-0 rounded-none! min-h-12 px-3! text-[var(--md-sys-color-on-surface)]! max-md:min-h-[48px]! max-md:text-[16px]!',
    variant: 'ghost',
    size: 'sm',
    ui: {
        base: 'text-[14px]! tracking-[0.1px] max-md:text-[16px]!',
        leadingIcon: 'size-6 text-[var(--md-sys-color-on-surface-variant)]',
    },
};

// Navigation rail destinations: a 56×32 full-corner active indicator holding
// a 24px Material Symbol. Hover and press add on-surface state layers; the
// selected destination fills with secondary-container.
const RailButtonClass =
    'h-8 w-14 my-1 shrink-0 flex items-center justify-center p-0! border-0! rounded-full! transition-colors duration-[var(--md-sys-motion-duration-short4,200ms)] ease-[var(--md-sys-motion-easing-standard)] focus-visible:outline-[length:3px]! focus-visible:outline-[color:var(--md-sys-color-secondary)]! focus-visible:outline-offset-[2px]! max-md:min-h-[40px]! max-md:min-w-[56px]!';
const SidebarRailButtonConfig = {
    variant: 'ghost',
    square: false,
    class: `${RailButtonClass} bg-transparent! text-[var(--md-sys-color-on-surface-variant)]! hover:text-[var(--md-sys-color-on-surface)]!`,
    ui: { leadingIcon: 'size-6' },
};
// Rail FAB: the M3 small FAB (40dp, 12dp corners, 24dp icon) on
// the primary color. The standard 56dp FAB is sized for an 80dp rail and
// crowds this app's 64px rail, so the small variant keeps M3's proportions.
const RailFabClass =
    'size-10 my-2 shrink-0 flex items-center justify-center p-0! border-0! rounded-[var(--md-sys-shape-corner-medium)]! bg-[var(--md-sys-color-primary)]! text-[var(--md-sys-color-on-primary)]! shadow-none! hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-primary)_8%,var(--md-sys-color-primary))]! active:bg-[color-mix(in_srgb,var(--md-sys-color-on-primary)_10%,var(--md-sys-color-primary))]! transition-colors duration-[var(--md-sys-motion-duration-short4,200ms)] ease-[var(--md-sys-motion-easing-standard)] focus-visible:outline-[length:3px]! focus-visible:outline-[color:var(--md-sys-color-secondary)]! focus-visible:outline-offset-[2px]!';

export const sidebarOverrides = {
    'div#sidebar.header:collapsed': {
        class: 'w-[64px]!',
    },
    'button[data-id="sidebar.filter"]': {
        class: 'border-0',
    },
    'button#sidebar.filter-item': SidebarPopoverButtonConfig,

    // M3 search bar: surface-container-high, full corners, no outline.
    'input#sidebar.search': {
        ui: {
            leadingIcon: 'size-6 text-[var(--md-sys-color-on-surface)]!',
            leading: 'ps-4',
            // Keep the shortcut hint inside the bar's 28px end corner.
            trailing: 'pe-4 gap-0',
            base: 'border-0! rounded-full! bg-[var(--md-sys-color-surface-container-high)]! hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,var(--md-sys-color-surface-container-high))]! ring-0! shadow-none! focus:ring-0! focus:shadow-none! ps-13! pe-20! text-[length:var(--md-sys-typescale-body-medium-size)]! tracking-[var(--md-sys-typescale-body-medium-tracking)] placeholder:text-[var(--md-sys-color-on-surface-variant)]! h-12! max-md:min-h-[48px]! max-md:text-[16px]!',
        },
    },
    'selectmenu#sidebar.project-select': {
        class: 'h-[40px] rounded-full border-0 ring-0 data-[state=open]:bg-[var(--md-sys-color-secondary-container)]! w-full cursor-pointer max-md:min-h-[40px]!',
        ui: {
            base: 'text-[14px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-0! rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-surface-container)] shadow-[var(--md-sys-elevation-level2)] text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none! max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
    },

    // Drawer items: full-corner pills, label-large, on-surface-variant.
    'div#sidebar.project-group-container': {
        class: 'text-[14px] font-medium border-0 rounded-full bg-transparent text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--m3-state-hover)] active:bg-[var(--m3-state-pressed)]',
    },
    // Rail "+" (opens the create menu) is the rail's FAB.
    'button#sidebar.new-chat': {
        ...SidebarRailButtonConfig,
        class: RailFabClass,
    },

    // Row overflow menu: a standard icon button.
    'button#sidebar.unified-item.trigger': {
        class: 'rounded-full! text-[var(--md-sys-color-on-surface-variant)]! hover:text-[var(--md-sys-color-on-surface)]! data-[state=open]:text-[var(--md-sys-color-on-surface)]!',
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
    // Navigation bar destinations: label below a 64×32 indicator pill (see styles.css).
    'button#sidebar.mobile-nav.item': {
        class: 'm3-nav-bar-item rounded-full text-[var(--md-sys-color-on-surface-variant)] bg-transparent! hover:text-[var(--md-sys-color-on-surface)]',
    },
    'button#sidebar.mobile-nav.item:active': {
        class: 'm3-nav-bar-item m3-nav-bar-item--active rounded-full text-[var(--md-sys-color-on-surface)] bg-transparent!',
    },
    'button#sidebar.mobile-nav.create-item': {
        class: 'rounded-full border-0 max-md:min-h-[48px]! max-md:text-[16px]!',
    },

    /* --- Collapsed sidebar --- */
    'button#sidebar.collapsed-page': {
        ...SidebarRailButtonConfig,
        ui: {
            base: 'ring-0! shadow-none!',
            leadingIcon: 'size-6',
        },
    },
    // Selected rail destination: secondary-container indicator.
    'button#sidebar.collapsed-page:active': {
        class: 'bg-[var(--md-sys-color-secondary-container)]! hover:bg-[var(--md-sys-color-secondary-container)]! text-[var(--md-sys-color-on-secondary-container)]!',
    },
};

export const sidebarCssSelectors = selectorStyles({
    // Navigation drawer sheet: surface-container-low; the rail sits beside it
    // on surface-container.
    '#sidebar-container-outer': {
        borderRight: 'none',
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
    },
    '.sidenav-header-separator': {
        borderBottom: 'none',
    },
    '.hud-button': {
        background: 'transparent',
        border: 'none',
        borderRadius: 'var(--md-sys-shape-corner-full)',
        boxShadow: 'none',
    },
    '#top-header': {
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderBottom: 'none',
    },
    '#top-header[data-sidebar-state="collapsed"]': {
        backgroundColor: 'var(--m3-rail-bg)',
        borderBottom: 'none',
        width: '64px',
        boxSizing: 'border-box',
    },
    '#nav-content-container': {
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
    },
    // Drawer section headlines: title-small in on-surface-variant.
    '.sidebar-section-heading': {
        fontSize: '14px',
        fontWeight: '500',
        letterSpacing: '0.1px',
        textTransform: 'none',
        color: 'var(--md-sys-color-on-surface-variant)',
    },
    '.page-link-btn': {
        border: '0',
        boxShadow: 'none',
        borderRadius: 'var(--md-sys-shape-corner-full)',
        minHeight: '56px',
        marginBottom: '0',
    },
    '.unified-sb-item': {
        borderRadius: 'var(--md-sys-shape-corner-full)',
        marginInline: '0',
        border: '0',
    },
    '.unified-sb-item-active': {
        background: 'var(--md-sys-color-secondary-container)',
    },
    '.sb-group-header-label': {
        fontSize: '14px',
        fontWeight: '500',
        letterSpacing: '0.1px',
        textTransform: 'none',
    },
    '.time-group-header .sb-group-header-label': {
        color: 'var(--md-sys-color-on-surface-variant)',
    },
    '.time-group-header': {
        marginBottom: '0.25rem',
    },
    '#nav-top-section .iconify': {
        fontSize: '24px',
        width: '24px',
        height: '24px',
    },
    '#nav-top-section .app-icon:has(> .iconify)': { width: '24px', height: '24px' },
    '.bottomnav-root .iconify': {
        fontSize: '24px !important',
        width: '24px',
        height: '24px',
    },
    '.bottomnav-root [data-connection-state] svg': { width: '20px', height: '20px' },
    // Always-visible 64px navigation rail (expanded SideBar AND collapsed layout).
    // Do NOT set width:100% — that collapses the expanded panel.
    '#nav-collapsed-container': {
        minWidth: '64px !important',
        maxWidth: '64px !important',
        width: '64px !important',
        backgroundColor: 'var(--m3-rail-bg)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        boxSizing: 'border-box',
        backdropFilter: 'none',
    },
    '#sidebar-content-collapsed': {
        width: '64px !important',
        minWidth: '64px !important',
        maxWidth: '64px !important',
        backgroundColor: 'var(--m3-rail-bg)',
        borderRight: '0',
        boxSizing: 'border-box',
    },
    '.bottomnav-root': {
        width: '100% !important',
        borderTop: 'none',
        paddingBottom: 'calc(16px + env(safe-area-inset-bottom))',
        paddingTop: '12px',
        gap: '12px !important',
    },
    // The FAB sits above the destinations with 12dp of separation.
    '#nav-pages-section': {
        borderTop: 'none',
        alignItems: 'center',
        position: 'relative',
        paddingTop: '12px',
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
        fontSize: '14px',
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
    // Small badge (6dp, error role) on the connection destination.
    '.bottomnav-root [data-connection-state="connected"] .sidebar-connection-status-bar': {
        display: 'block',
        position: 'absolute',
        right: '14px',
        top: '2px',
        width: '6px',
        height: '6px',
        borderRadius: '50%',
        boxShadow: 'none',
    },
    '#nav-footer-section': {
        alignItems: 'center',
        paddingLeft: '0',
        paddingRight: '0',
    },
    // M3 navigation bar: surface-container, 80dp, no divider.
    '#mobile-bottom-nav': {
        backgroundColor: 'var(--md-sys-color-surface-container)',
        borderTop: '0',
    },
    // M3 forbids a FAB inside the navigation bar, so Create becomes a
    // destination whose 64×32 indicator is always filled with primary-container.
    '#mobile-bottom-nav .mobile-nav-create-fab': {
        width: '64px',
        height: '32px',
        marginTop: '0',
        marginBottom: '0',
        border: '0',
        borderRadius: 'var(--md-sys-shape-corner-full)',
        background: 'var(--md-sys-color-primary-container)',
        color: 'var(--md-sys-color-on-primary-container)',
        boxShadow: 'none',
        transform: 'none',
        filter: 'none',
    },
});
