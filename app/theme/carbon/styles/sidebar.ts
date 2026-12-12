import { selectorStyles } from '../../_shared/selector-styles';

// Carbon overflow-menu item: 40px rows, body-compact-01, $text-secondary.
const SidebarPopoverButtonConfig = {
    class: 'justify-start font-normal !normal-case border-0 rounded-none! min-h-[40px] text-[var(--cds-text-secondary)]! hover:text-[var(--cds-text-primary)]! hover:bg-[var(--cds-layer-hover-01)]! max-md:min-h-[48px]! max-md:text-[16px]!',
    variant: 'ghost',
    size: 'sm',
    ui: {
        base: 'text-[14px]! tracking-[0.16px] max-md:text-[16px]!',
    },
};

// Danger menu item: plain at rest, $button-danger-primary fill on hover and focus.
const SidebarPopoverDangerConfig = {
    ...SidebarPopoverButtonConfig,
    class: 'justify-start font-normal !normal-case border-0 rounded-none! min-h-[40px] text-[var(--cds-text-secondary)]! hover:text-[var(--cds-text-on-color)]! hover:bg-[var(--cds-button-danger-primary)]! focus-visible:text-[var(--cds-text-on-color)]! focus-visible:bg-[var(--cds-button-danger-primary)]! max-md:min-h-[48px]! max-md:text-[16px]!',
};

// Carbon UI shell side-nav rail: full-width 48px items with 20px icons.
// Hover is $background-hover; the current page adds $background-selected and
// Carbon's 3px $border-interactive marker on the leading edge.
const RailButtonClass =
    'relative h-[var(--carbon-control-rail,48px)] w-full! aspect-auto! shrink-0 flex items-center justify-center p-0! border-0! rounded-none! transition-colors duration-[var(--cds-duration-fast-02,110ms)] ease-[var(--cds-easing-standard-productive)] focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-focus)]! focus-visible:-outline-offset-2! max-md:min-h-[48px]! max-md:min-w-[48px]!';
const SidebarRailButtonConfig = {
    variant: 'ghost',
    square: true,
    class: `${RailButtonClass} bg-transparent! text-[var(--cds-icon-secondary)]! hover:text-[var(--cds-icon-primary)]! hover:bg-[var(--cds-background-hover)]! active:bg-[var(--cds-background-active)]!`,
    ui: { leadingIcon: 'size-5' },
};
const RailSelectedClass =
    "bg-[var(--cds-background-selected)]! hover:bg-[var(--cds-background-selected-hover)]! text-[var(--cds-icon-primary)]! before:content-[''] before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-[var(--cds-border-interactive)]";

const SidebarPageBackConfig = {
    class: 'rounded-none! bg-transparent! text-[var(--cds-text-primary)]! hover:bg-[var(--cds-background-hover)]! active:bg-[var(--cds-background-active)]!',
};
const SidebarPageCreateConfig = {
    class: 'rounded-none! bg-transparent! text-[var(--cds-link-primary)]! hover:bg-[var(--cds-background-hover)]! active:bg-[var(--cds-background-active)]!',
};

export const sidebarOverrides = {
    'div#sidebar.header:collapsed': {
        class: 'w-[var(--app-rail-width,48px)]!',
    },
    'button[data-id="sidebar.filter"]': {
        class: 'border-0',
    },
    'button#sidebar.filter-item': SidebarPopoverButtonConfig,

    'input#sidebar.search': {
        ui: {
            leadingIcon: 'size-4 text-[var(--cds-icon-secondary)]!',
            // Carbon search (md, 40px) on $field-01.
            base: 'h-[40px]! text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
        },
    },
    'selectmenu#sidebar.project-select': {
        class: 'h-[40px] rounded-none! border-0 ring-0 data-[state=open]:bg-[var(--cds-layer-hover-01)]! w-full cursor-pointer max-md:min-h-[40px]!',
        ui: {
            base: 'text-[14px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-0! rounded-none! bg-[var(--cds-layer-01)] shadow-[0_2px_6px_var(--cds-shadow)] text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none! max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
    },

    // Carbon side-nav link: 32px rows, heading-compact-01 in $text-secondary.
    'div#sidebar.project-group-container': {
        class: 'text-[14px] font-normal border-0 rounded-none! bg-transparent text-[var(--cds-text-secondary)] hover:text-[var(--cds-text-primary)] hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)]',
    },
    // Rail "+" opens the create menu: Carbon's primary icon button (Blue 60 square).
    'button#sidebar.new-chat': {
        ...SidebarRailButtonConfig,
        class: `${RailButtonClass} w-[48px]! bg-[var(--cds-button-primary)]! text-[var(--cds-icon-on-color)]! hover:bg-[var(--cds-button-primary-hover)]! active:bg-[var(--cds-button-primary-active)]! focus-visible:shadow-[inset_0_0_0_1px_var(--cds-focus),inset_0_0_0_3px_var(--cds-focus-inset)]!`,
    },

    // List page headers: "Home" is a ghost button, "New …" its $link-primary twin.
    'button#sidebar.chats-home': SidebarPageBackConfig,
    'button#sidebar.documents-home': SidebarPageBackConfig,
    'button#sidebar.chats-new-chat': SidebarPageCreateConfig,
    'button#sidebar.documents-new-document': SidebarPageCreateConfig,
    'button#sidebar.projects-new-project': SidebarPageCreateConfig,

    // Carbon overflow-menu trigger: $icon-secondary, $layer-hover fill, open state selected.
    'button#sidebar.unified-item.trigger': {
        class: 'rounded-none! text-[var(--cds-icon-secondary)]! hover:text-[var(--cds-icon-primary)]! hover:bg-[var(--cds-layer-hover-01)]! data-[state=open]:bg-[var(--cds-layer-01)]! data-[state=open]:text-[var(--cds-icon-primary)]! data-[state=open]:shadow-[0_2px_6px_var(--cds-shadow)]',
    },
    'button#sidebar.thread-rename': SidebarPopoverButtonConfig,
    'button#sidebar.thread-add-to-project': SidebarPopoverButtonConfig,
    'button#sidebar.thread-delete': SidebarPopoverDangerConfig,
    'button#sidebar.thread-extra-action': SidebarPopoverButtonConfig,
    'button#sidebar.document-rename': SidebarPopoverButtonConfig,
    'button#sidebar.document-add-to-project': SidebarPopoverButtonConfig,
    'button#sidebar.document-delete': SidebarPopoverDangerConfig,
    'button#sidebar.document-extra-action': SidebarPopoverButtonConfig,
    'button#sidebar.project-rename': SidebarPopoverButtonConfig,
    'button#sidebar.project-delete': SidebarPopoverDangerConfig,
    'button#sidebar.project-extra-action': SidebarPopoverButtonConfig,

    /* --- Bottom nav buttons: clean, borderless --- */
    'button#sidebar.bottom-nav.info': SidebarRailButtonConfig,
    'button#sidebar.bottom-nav.connect': SidebarRailButtonConfig,
    'button#sidebar.bottom-nav.auth': SidebarRailButtonConfig,
    // The toggle lives in the UI shell header band: a 48px header global action.
    'button#sidebar.toggle': {
        variant: 'ghost',
        square: true,
        class: 'size-12! shrink-0 flex items-center justify-center p-0! border-0! rounded-none! bg-transparent! text-[var(--cds-shell-header-text-hover)]! hover:bg-[var(--cds-shell-header-hover)]! active:bg-[var(--cds-shell-header-active)]! focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-[color:var(--cds-shell-header-focus)]! focus-visible:-outline-offset-2! transition-colors duration-[var(--cds-duration-fast-02,110ms)]',
        ui: { leadingIcon: 'size-5' },
    },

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
        class: 'relative rounded-none! text-[var(--cds-icon-secondary)] hover:bg-[var(--cds-background-hover)] hover:text-[var(--cds-icon-primary)] active:bg-[var(--cds-background-active)]',
    },
    // Mobile current item: Carbon's 3px $border-interactive marker on the top edge.
    'button#sidebar.mobile-nav.item:active': {
        class: "relative rounded-none! bg-[var(--cds-background-selected)] text-[var(--cds-icon-primary)] hover:bg-[var(--cds-background-selected-hover)] hover:text-[var(--cds-icon-primary)] before:content-[''] before:absolute before:inset-x-0 before:top-0 before:h-[3px] before:bg-[var(--cds-border-interactive)]",
    },
    'button#sidebar.mobile-nav.create-item': {
        class: 'rounded-none! border-0 max-md:min-h-[48px]! max-md:text-[16px]!',
    },

    /* --- Collapsed sidebar --- */
    'button#sidebar.collapsed-page': {
        ...SidebarRailButtonConfig,
        ui: {
            base: 'ring-0! shadow-none!',
            leadingIcon: 'size-5',
        },
    },
    'button#sidebar.collapsed-page:active': {
        class: RailSelectedClass,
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
        borderRight: '1px solid var(--cds-border-subtle-01)',
        boxSizing: 'border-box',
    },
    '.sidenav-header-separator': {
        borderBottom: 'none',
    },
    '.hud-button': {
        background: 'transparent',
        border: 'none',
        borderRadius: '0',
        boxShadow: 'none',
    },
    // UI shell header band: always Gray 100, 48px, 1px $border-subtle seam.
    '#top-header': {
        backgroundColor: 'var(--cds-shell-header-background)',
        borderBottom: '1px solid var(--cds-shell-header-border)',
        minHeight: '48px',
        height: '48px',
        boxSizing: 'border-box',
    },
    '#top-header[data-sidebar-state="collapsed"]': {
        backgroundColor: 'var(--cds-shell-header-background)',
        borderBottom: '1px solid var(--cds-shell-header-border)',
        width: 'var(--app-rail-width, 48px)',
        boxSizing: 'border-box',
    },
    '#nav-content-container': {
        backgroundColor: 'var(--md-surface)',
    },
    // Carbon label-01: 12/16, 0.32px tracking, $text-secondary.
    '.sidebar-section-heading': {
        fontSize: '12px',
        fontWeight: '400',
        textTransform: 'none',
        letterSpacing: '0.32px',
        color: 'var(--cds-text-secondary)',
    },
    '.page-link-btn': {
        border: '0',
        boxShadow: 'none',
        borderRadius: '0',
        minHeight: '48px',
        marginBottom: '0',
    },
    '.unified-sb-item': {
        borderRadius: '0',
        marginInline: '0',
        border: '0',
    },
    // Carbon side-nav current link: $background-selected with the 3px marker.
    '.unified-sb-item-active': {
        background: 'var(--cds-background-selected)',
        boxShadow: 'inset 3px 0 0 var(--cds-border-interactive)',
    },
    '.sb-group-header-label': {
        fontSize: '12px',
        fontWeight: '400',
        letterSpacing: '0.32px',
        textTransform: 'none',
    },
    '.time-group-header .sb-group-header-label': {
        color: 'var(--cds-text-helper)',
    },
    '.time-group-header': {
        marginBottom: '0',
    },
    // Carbon icons stand alone at 16/20px; no tinted badges behind them.
    '.page-link-accent-chats .page-link-icon-container': {
        background: 'transparent',
        color: 'var(--cds-icon-primary)',
    },
    '#nav-top-section .iconify': {
        fontSize: '20px',
        width: '20px',
        height: '20px',
    },
    '#nav-top-section .app-icon:has(> .iconify)': { width: '20px', height: '20px' },
    '.bottomnav-root .iconify': {
        fontSize: '20px !important',
        width: '20px',
        height: '20px',
    },
    // The filled OpenRouter mark reads heavier than linear icons, so it sits a size down.
    '.bottomnav-root [data-connection-state] svg': { width: '20px', height: '20px' },
    // Always-visible icon rail (layout.railWidth, Carbon's 48px) (expanded SideBar AND collapsed layout).
    // Do NOT set width:100% — that collapses the expanded panel.
    // The collapsed layout renders the rail with this id; the expanded one
    // renders it as #sidebar-content-collapsed (below).
    '#nav-collapsed-container': {
        minWidth: 'var(--app-rail-width, 48px) !important',
        maxWidth: 'var(--app-rail-width, 48px) !important',
        width: 'var(--app-rail-width, 48px) !important',
        backgroundColor: 'var(--carbon-rail-bg)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        boxSizing: 'border-box',
        backdropFilter: 'none',
    },
    // SideBar passes this id to the rail root, so rail-wide rules belong here.
    '#sidebar-content-collapsed': {
        width: 'var(--app-rail-width, 48px) !important',
        minWidth: 'var(--app-rail-width, 48px) !important',
        maxWidth: 'var(--app-rail-width, 48px) !important',
        // A barely-there tint (#FAFAFA on white) separates the rail from the panel.
        backgroundColor: 'var(--carbon-rail-bg)',
        borderRight: '1px solid var(--cds-border-subtle-00)',
        boxSizing: 'border-box',
    },
    // Full rail width so bottom icons share the top icons' center line.
    '.bottomnav-root': {
        width: '100% !important',
        borderTop: '1px solid var(--cds-border-subtle-00)',
        padding: '0 0 env(safe-area-inset-bottom) !important',
        gap: '0 !important',
    },
    '#nav-pages-section': {
        borderTop: 'none',
        alignItems: 'stretch',
        paddingTop: '0',
    },
    '#nav-top-section': {
        alignItems: 'stretch',
        // "+" sits flush under the header band; 48px items stack without gaps.
        padding: '0',
        width: '100%',
        scrollbarWidth: 'none',
    },
    '#nav-top-section .new-chat-wrapper': {
        paddingRight: '0',
        justifyContent: 'center',
    },
    '.bottomnav-root .sidebar-rail-caption': { display: 'none' },
    '.bottomnav-root .sb-bottom-border': { display: 'none' },
    '.bottomnav-root [data-connection-state]': {
        position: 'relative',
    },
    '.bottomnav-root .sidebar-connection-status-bar': { display: 'none' },
    // Carbon badge indicator: an 8px dot on the icon's top-end corner.
    '.bottomnav-root [data-connection-state="connected"] .sidebar-connection-status-bar': {
        display: 'block',
        position: 'absolute',
        insetInlineEnd: '10px',
        top: '10px',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
    },
    '#nav-collapsed-container > .sidebar-bottom-section': { width: '100%' },
    '#nav-footer-section': {
        width: '100%',
        alignItems: 'stretch',
        paddingLeft: '0',
        paddingRight: '0',
    },
    /* Mobile bottom nav bar — hairline top edge, soft FAB shadow */
    '#mobile-bottom-nav': {
        backgroundColor: 'var(--cds-background)',
        borderTop: '1px solid var(--cds-border-subtle-01)',
    },
    // Carbon is flat: the create action is a square primary button, no shadow.
    '#mobile-bottom-nav .mobile-nav-create-fab': {
        boxShadow: 'none',
        borderRadius: '0',
    },
});
