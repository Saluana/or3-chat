import { selectorStyles } from '../../_shared/selector-styles';

// Carbon ghost icon buttons (lg, 48px) along the prompt field's edge.
const chatInputButtonConfig = {
    variant: 'ghost' as const,
    size: 'sm' as const,
    class: 'min-h-[48px] w-[48px] text-[var(--cds-icon-primary)] flex items-center justify-center p-0 rounded-none! hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] border-0 max-md:min-h-[48px]! max-md:min-w-[48px]!',
};

export const chatOverrides = {
    'button#shell.pane-close': {
        class: 'flex items-center justify-center border-0',
    },
    'button#chat.scroll-to-bottom': {
        trailing: true,
        // Carbon secondary icon button floating over the thread.
        class: 'text-[12px] bg-[var(--cds-button-secondary)] text-[var(--cds-text-on-color)] hover:bg-[var(--cds-button-secondary-hover)] active:bg-[var(--cds-button-secondary-active)] shadow-none rounded-none! size-10 p-0 flex items-center justify-center',
        label: 'Scroll to bottom',
    },
    // Message action buttons: subtle gray icons
    // Disabled actions (retry/branch/edit while a reply streams) dim and take no hover
    // fill, so they read as unavailable rather than as filled buttons.
    'button.message': {
        class: 'flex items-center justify-center bg-transparent disabled:bg-transparent! aria-disabled:bg-transparent! disabled:hover:bg-transparent aria-disabled:hover:bg-transparent disabled:active:bg-transparent disabled:text-[var(--cds-icon-disabled)]! aria-disabled:text-[var(--cds-icon-disabled)]! text-[var(--cds-icon-secondary)] hover:text-[var(--cds-icon-primary)] hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] border-0 rounded-none!',
    },
    'button#message.reasoning-toggle': {
        class: 'flex items-center justify-center bg-transparent text-[var(--cds-link-primary)] hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] border-0 rounded-none!',
    },
    /* --- Chat Input --- */
    'button#chat.send': {
        variant: 'solid',
        color: 'primary',
        class: 'theme-btn flex items-center justify-center bg-[var(--cds-button-primary)] hover:bg-[var(--cds-button-primary-hover)]! active:bg-[var(--cds-button-primary-active)]! text-[var(--cds-icon-on-color)]! rounded-none! border-0!',
    },
    'button#chat.stop': {
        variant: 'solid',
        color: 'error',
        class: 'flex items-center justify-center rounded-none! border-0!',
    },
    'div#chat.editor': {
        class: 'text-[16px]',
    },
    'button#chat.attach': chatInputButtonConfig,
    'button#chat.settings': chatInputButtonConfig,
    'selectmenu#chat.model-select': {
        class: 'h-[40px] rounded-none! border-0 border-b border-[color:var(--cds-border-strong-01)] px-4 bg-[var(--cds-field-01)] w-full min-w-[100px] max-w-[320px] ring-0! hover:bg-[var(--cds-field-hover-01)]! cursor-pointer text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
        ui: {
            base: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            item: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            itemLabel: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-0 rounded-none! bg-[var(--cds-layer-01)] shadow-[0_2px_6px_var(--cds-shadow)] text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none shadow-none! rounded-none! max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
    },
    'button.settings': {
        class: 'rounded-none text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0',
        ui: {
            label: 'text-[14px]! max-md:text-[16px]!',
        },
    },
    // Full-width rows are rounded by their group; the header's icon buttons keep the theme radius.
    'button.settings#settings.header-action': {
        class: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    'button.settings#settings.close': {
        class: 'rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    'modal#dashboard.shell': {
        ui: {
            body: 'p-0!',
        },
    },
    'div#message.user-container': {
        // Carbon for AI "sent" bubble: $chat-bubble-user, squared top-end corner.
        class: 'px-4! py-3! bg-[var(--cds-chat-bubble-user)] rounded-[8px_0_8px_8px]!',
    },
};

export const chatCssSelectors = selectorStyles({
    // Carbon accordion-style disclosure on $layer-01.
    '#btn-reasoning-toggle': {
        backgroundColor: 'var(--cds-layer-01)',
        border: 'none',
        borderRadius: '0',
    },
    '#btn-reasoning-toggle:hover': {
        backgroundColor: 'var(--cds-layer-hover-01)',
    },
    '.reasoning-box': {
        background: 'var(--cds-layer-01)',
        border: 'none',
        borderInlineStart: '2px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
    },
    '.cm-text-user': {
        color: 'var(--md-on-surface)',
    },
    '.cm-action-group': {
        backgroundColor: 'transparent',
        border: '0',
        boxShadow: 'none',
    },
    '.chat-container-root:not(:last-child)': {
        borderRight: '1px solid var(--cds-border-subtle-01)',
    },
    '.chat-container-root:not(:first-child)': {
        borderTop: '1px solid var(--cds-border-subtle-01) !important',
    },
    '.cm-assistant': {
        backgroundColor: 'transparent',
    },
    '.chat-settings-switch': {
        height: '32px',
    },
    '#btn-collapse-attachments': {
        backgroundColor: 'transparent !important',
        color: 'var(--cds-icon-secondary) !important',
        cursor: 'pointer',
    },
    '.tool-call-indicator': {
        backgroundColor: 'transparent',
        border: 'none',
        overflow: 'visible',
        boxShadow: 'none',
        marginTop: '8px',
        marginBottom: '8px',
    },
    '.tool-call-indicator-details': {
        background: 'transparent !important',
        border: 'none !important',
    },
    '.tool-call-indicator-summary': {
        background: 'transparent !important',
        padding: '4px 0',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
    },
    '.tool-call-indicator-summary:hover': {
        color: 'var(--cds-text-primary) !important',
    },
    '.tool-call-expanded-content': {
        borderTop: 'none',
        backgroundColor: 'transparent',
    },
    '.retro-tool-call-content': {
        // Carbon code snippet (multi-line): $layer-01, code-01.
        backgroundColor: 'var(--cds-layer-01) !important',
        border: 'none !important',
        borderRadius: '0 !important',
        fontFamily: 'var(--font-mono) !important',
        fontSize: '12px !important',
        lineHeight: '16px',
        letterSpacing: '0.32px',
        padding: '16px !important',
        margin: '8px 0 !important',
        overflowX: 'auto',
        color: 'var(--cds-text-primary)',
    },
    '.tool-call-header-text': {
        color: 'var(--cds-text-primary)',
        fontSize: '14px',
        fontWeight: '400',
        letterSpacing: '0.16px',
    },
    '.tool-call-header-text:nth-of-type(2)': {
        // Carbon gray tag: 24px pill, label-01.
        fontSize: '12px !important',
        fontWeight: '400',
        lineHeight: '16px',
        textTransform: 'none',
        letterSpacing: '0.32px',
        backgroundColor: 'var(--cds-layer-accent-01)',
        color: 'var(--cds-text-primary) !important',
        padding: '4px 8px',
        borderRadius: '24px',
        border: 'none',
    },
    '.tool-call-indicator-summary-icon': {
        color: 'var(--cds-icon-secondary) !important',
        display: 'flex',
        alignItems: 'center',
    },
    '.tool-call-indicator-summary-icon .iconify': {
        color: 'var(--cds-icon-secondary) !important',
    },
    // Expanded tool output sits on the caption step like the other detail text.
    '.tool-call-detail-value': {
        fontSize: '12px',
    },
});
