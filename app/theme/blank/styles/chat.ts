// ChatGPT-style button config: minimal, borderless, round
const chatInputButtonConfig = {
    variant: 'ghost' as const,
    size: 'sm' as const,
    class: 'min-h-[32px] w-[32px] text-[var(--md-on-surface-variant)] flex items-center justify-center p-0 rounded-full hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0 max-md:min-h-[40px]! max-md:min-w-[40px]!',
};

export const chatOverrides = {
    'button#shell.pane-close': {
        class: 'flex items-center justify-center border-0',
    },
    'button#chat.scroll-to-bottom': {
        trailing: true,
        class: 'text-xs bg-[var(--md-surface)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] shadow-md rounded-full  p-2 flex items-center justify-center',
        label: 'Scroll to bottom',
    },
    // Message action buttons: subtle gray icons
    // Disabled actions (retry/branch/edit while a reply streams) dim and take no hover
    // fill, so they read as unavailable rather than as filled buttons.
    'button.message': {
        class: 'flex items-center justify-center bg-transparent disabled:bg-transparent aria-disabled:bg-transparent disabled:hover:bg-transparent aria-disabled:hover:bg-transparent disabled:active:bg-transparent disabled:opacity-40 aria-disabled:opacity-40 text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    'button#message.reasoning-toggle': {
        class: 'flex items-center justify-center bg-transparent text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    /* --- Chat Input --- */
    'button#chat.send': {
        variant: 'solid',
        color: 'primary',
        class: 'theme-btn flex items-center justify-center bg-[var(--md-on-surface)] hover:bg-[var(--md-on-surface)]/80! active:bg-[var(--md-on-surface)]/70! disabled:opacity-30! aria-disabled:opacity-30! text-[var(--md-surface)]! rounded-full! border-0!',
    },
    'button#chat.stop': {
        variant: 'solid',
        color: 'error',
        class: 'flex items-center justify-center rounded-full! border-0!',
    },
    'div#chat.editor': {
        class: 'text-[16px]',
    },
    'button#chat.attach': chatInputButtonConfig,
    'button#chat.settings': chatInputButtonConfig,
    'selectmenu#chat.model-select': {
        class: 'h-[36px] rounded-full border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] px-3 bg-transparent w-full min-w-[100px] max-w-[320px] ring-0! hover:bg-[var(--md-surface-hover)]! cursor-pointer text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
        ui: {
            base: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            item: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            itemLabel: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-[length:var(--md-border-width)] border-[color:color-mix(in_srgb,var(--md-border-color)_45%,transparent)] rounded-[var(--md-border-radius-large,var(--md-border-radius))] bg-[var(--md-surface)] shadow-lg text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none shadow-none! rounded-t-[var(--md-border-radius-large,var(--md-border-radius))]! max-md:min-h-[40px]! max-md:text-[16px]!',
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
        class: 'px-4! py-3! bg-[var(--md-surface-hover)] rounded-[var(--blank-radius-xl,20px)]',
    },
};

export const chatCssSelectors = {
    '#btn-reasoning-toggle': {
        style: {
            backgroundColor: 'var(--md-surface-hover)',
            border: 'none',
            borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        },
    },
    '#btn-reasoning-toggle:hover': {
        style: {
            backgroundColor: 'var(--md-surface-active)',
        },
    },
    '.reasoning-box': {
        style: {
            background: 'var(--md-surface-hover)',
            border: 'none',
            borderRadius: 'var(--md-border-radius-small, var(--md-border-radius))',
        },
    },
    '.cm-text-user': {
        style: {
            color: 'var(--md-on-surface)',
        },
    },
    '.cm-action-group': {
        style: {
            backgroundColor: 'transparent',
            border: '0',
            boxShadow: 'none',
        },
    },
    '.chat-container-root:not(:last-child)': {
        style: {
            borderRight: 'var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-border-color)',
        },
    },
    '.chat-container-root:not(:first-child)': {
        style: {
            borderTop: 'var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-border-color) !important',
        },
    },
    '.cm-assistant': {
        style: {
            backgroundColor: 'transparent',
        },
    },
    '.chat-settings-switch': {
        style: {
            height: '32px',
        },
    },
    '#btn-collapse-attachments': {
        style: {
            backgroundColor: 'transparent !important',
            color: 'var(--md-on-surface-variant) !important',
            cursor: 'pointer',
        },
    },
    '.tool-call-indicator': {
        style: {
            backgroundColor: 'transparent',
            border: 'none',
            overflow: 'visible',
            boxShadow: 'none',
            marginTop: '8px',
            marginBottom: '8px',
        },
    },
    '.tool-call-indicator-details': {
        style: {
            background: 'transparent !important',
            border: 'none !important',
        },
    },
    '.tool-call-indicator-summary': {
        style: {
            background: 'transparent !important',
            padding: '4px 0',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
        },
    },
    '.tool-call-indicator-summary:hover': {
        style: {
            color: 'var(--md-on-surface) !important',
        },
    },
    '.tool-call-expanded-content': {
        style: {
            borderTop: 'none',
            backgroundColor: 'transparent',
        },
    },
    '.retro-tool-call-content': {
        style: {
            backgroundColor: 'var(--md-surface-hover) !important',
            border: 'none !important',
            borderRadius: 'var(--md-border-radius-small, var(--md-border-radius)) !important',
            fontFamily: 'var(--font-mono) !important',
            fontSize: '12px !important',
            padding: '12px !important',
            margin: '8px 0 !important',
            overflowX: 'auto',
            color: 'var(--md-on-surface)',
        },
    },
    '.tool-call-header-text': {
        style: {
            color: 'var(--md-on-surface)',
            fontSize: '14px',
            fontWeight: '500',
        },
    },
    '.tool-call-header-text:nth-of-type(2)': {
        style: {
            fontSize: '12px !important',
            fontWeight: '500',
            textTransform: 'none',
            letterSpacing: 'normal',
            backgroundColor: 'var(--md-surface-active)',
            color: 'var(--md-on-surface) !important',
            padding: '2px 8px',
            borderRadius: '999px',
            border: 'none',
        },
    },
    '.tool-call-indicator-summary-icon': {
        style: {
            color: 'var(--md-on-surface-variant) !important',
            display: 'flex',
            alignItems: 'center',
        },
    },
    '.tool-call-indicator-summary-icon .iconify': {
        style: {
            color: 'var(--md-on-surface-variant) !important',
        },
    },
    // Expanded tool output sits on the caption step like the other detail text.
    '.tool-call-detail-value': {
        style: {
            fontSize: '12px',
        },
    },
};
