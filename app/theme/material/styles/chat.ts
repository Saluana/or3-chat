import { selectorStyles } from '../../_shared/selector-styles';

// M3 standard icon buttons: on-surface-variant glyph, full-corner state layer.
const chatInputButtonConfig = {
    variant: 'ghost' as const,
    size: 'sm' as const,
    class: 'min-h-[32px] w-[32px] text-[var(--md-on-surface-variant)] flex items-center justify-center p-0 rounded-full hover:bg-[var(--m3-state-hover)] active:bg-[var(--m3-state-pressed)] border-0 max-md:min-h-[40px]! max-md:min-w-[40px]!',
};

export const chatOverrides = {
    'input#chat.widget-search': {
        variant: 'soft' as const,
        color: 'neutral' as const,
        size: 'lg' as const,
        ui: {
            leading: 'ps-4',
            leadingIcon: 'size-6 text-[var(--md-sys-color-on-surface)]!',
            base: 'ps-14! rounded-[var(--md-sys-shape-corner-full)]! bg-[var(--md-sys-color-surface-container-high)]! border-0! ring-0! text-[var(--md-sys-color-on-surface)]! placeholder:text-[var(--md-sys-color-on-surface-variant)]! caret-[var(--md-sys-color-primary)] shadow-none! focus:shadow-[var(--md-sys-elevation-level1)]!',
        },
    },
    'button#shell.pane-close': {
        class: 'flex items-center justify-center border-0',
    },
    'button#chat.scroll-to-bottom': {
        // Small FAB (surface variant): 40dp, 12dp corners, level 3. Icon only: a
        // `label` would still take up flex space and push the arrow off centre.
        square: true,
        class: 'text-xs size-10 bg-[var(--md-sys-color-surface-container-high)] text-[var(--md-sys-color-primary)] hover:bg-[color-mix(in_srgb,var(--md-sys-color-primary)_8%,var(--md-sys-color-surface-container-high))] active:bg-[color-mix(in_srgb,var(--md-sys-color-primary)_10%,var(--md-sys-color-surface-container-high))] shadow-[var(--md-sys-elevation-level3)] hover:shadow-[var(--md-sys-elevation-level4)] rounded-[var(--md-sys-shape-corner-medium)]! p-2 flex items-center justify-center',
        'aria-label': 'Scroll to bottom',
    },
    // Message actions: M3 standard icon buttons (on-surface-variant, full corners).
    // Disabled actions (retry/branch/edit while a reply streams) dim and take no hover
    // fill, so they read as unavailable rather than as filled buttons.
    'button.message': {
        class: 'flex items-center justify-center bg-transparent disabled:bg-transparent aria-disabled:bg-transparent disabled:hover:bg-transparent aria-disabled:hover:bg-transparent disabled:active:bg-transparent disabled:opacity-38 aria-disabled:opacity-38 text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--m3-state-hover)] active:bg-[var(--m3-state-pressed)] border-0 rounded-full',
    },
    // Inline edit actions: a text button beside a filled one.
    'button#message.cancel-edit': {
        variant: 'ghost',
        color: 'primary',
        class: 'px-4! text-[var(--md-sys-color-primary)]!',
    },
    'button#message.save-edit': {
        variant: 'solid',
        color: 'primary',
        class: 'px-4! bg-[var(--md-sys-color-primary)]! text-[var(--md-sys-color-on-primary)]!',
    },
    'button#message.reasoning-toggle': {
        class: 'flex items-center justify-center bg-transparent text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--m3-state-hover)] active:bg-[var(--m3-state-pressed)] border-0 rounded-[var(--md-sys-shape-corner-small)]',
    },
    /* --- Chat Input --- */
    'button#chat.send': {
        variant: 'solid',
        color: 'primary',
        // The shared state layer owns hover and press. Keep the base fill unchanged.
        class: 'theme-btn flex items-center justify-center bg-[var(--md-sys-color-primary)] disabled:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_12%,transparent)]! disabled:text-[color-mix(in_srgb,var(--md-sys-color-on-surface)_38%,transparent)]! aria-disabled:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_12%,transparent)]! aria-disabled:text-[color-mix(in_srgb,var(--md-sys-color-on-surface)_38%,transparent)]! text-[var(--md-sys-color-on-primary)]! rounded-full! border-0!',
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
        // Assist-chip shape: 32dp, 8dp corners, outline-variant border.
        class: 'h-8 rounded-[var(--md-sys-shape-corner-small)]! border border-[color:var(--md-sys-color-outline-variant)] px-3 bg-transparent w-full min-w-[100px] max-w-[320px] ring-0! hover:bg-[var(--m3-state-hover)]! cursor-pointer text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
        ui: {
            base: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            value: 'text-[14px]! max-md:text-[16px]!',
            placeholder: 'text-[14px]! max-md:text-[16px]!',
            item: 'text-[14px]! max-md:min-h-[40px]! max-md:text-[16px]!',
            itemLabel: 'text-[14px]! max-md:text-[16px]!',
            content:
                'ring-0! border-0! rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-surface-container)] shadow-[var(--md-sys-elevation-level2)] text-[14px]! max-md:text-[16px]!',
        },
        searchInput: {
            ui: {
                base: 'text-[14px]! rounded-none shadow-none! rounded-t-[var(--md-sys-shape-corner-extra-small)]! max-md:min-h-[40px]! max-md:text-[16px]!',
            },
        },
    },
    'button.settings': {
        class: 'rounded-none text-[var(--md-sys-color-on-surface)] hover:bg-[var(--m3-state-hover)] active:bg-[var(--m3-state-pressed)] border-0',
        ui: {
            label: 'text-[14px]! max-md:text-[16px]!',
        },
    },
    // Full-width rows are rounded by their group; header actions are standard icon buttons.
    'button.settings#settings.header-action': {
        class: 'rounded-full!',
    },
    'button.settings#settings.close': {
        class: 'rounded-full!',
    },
    'modal#dashboard.shell': {
        ui: {
            body: 'p-0!',
        },
    },
    'div#message.user-container': {
        class: 'px-4! py-3! bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)] rounded-[20px_20px_4px_20px]',
    },
};

export const chatCssSelectors = selectorStyles({
    // Reasoning toggle is an assist chip; the trace sits on a filled card.
    '#btn-reasoning-toggle': {
        backgroundColor: 'transparent',
        border: '1px solid var(--md-sys-color-outline-variant)',
        borderRadius: 'var(--md-sys-shape-corner-small)',
    },
    '#btn-reasoning-toggle:hover': {
        backgroundColor: 'var(--m3-state-hover)',
    },
    '.reasoning-box': {
        background: 'var(--md-sys-color-surface-container-low)',
        border: 'none',
        borderRadius: 'var(--md-sys-shape-corner-medium)',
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
        borderRight: '1px solid var(--md-sys-color-outline-variant)',
    },
    '.chat-container-root:not(:first-child)': {
        borderTop: '1px solid var(--md-sys-color-outline-variant) !important',
    },
    '.cm-assistant': {
        backgroundColor: 'transparent',
    },
    '.chat-settings-switch': {
        height: '32px',
    },
    '#btn-collapse-attachments': {
        backgroundColor: 'transparent !important',
        color: 'var(--md-on-surface-variant) !important',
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
        color: 'var(--md-on-surface) !important',
    },
    '.tool-call-expanded-content': {
        borderTop: 'none',
        backgroundColor: 'transparent',
    },
    '.retro-tool-call-content': {
        backgroundColor: 'var(--md-sys-color-surface-container-low) !important',
        border: 'none !important',
        borderRadius: 'var(--md-sys-shape-corner-medium) !important',
        fontFamily: 'var(--font-mono) !important',
        fontSize: '12px !important',
        padding: '12px !important',
        margin: '8px 0 !important',
        overflowX: 'auto',
        color: 'var(--md-on-surface)',
    },
    '.tool-call-header-text': {
        color: 'var(--md-on-surface)',
        fontSize: '14px',
        fontWeight: '500',
    },
    '.tool-call-header-text:nth-of-type(2)': {
        fontSize: '12px !important',
        fontWeight: '500',
        textTransform: 'none',
        letterSpacing: 'normal',
        backgroundColor: 'var(--md-sys-color-secondary-container)',
        color: 'var(--md-sys-color-on-secondary-container) !important',
        padding: '2px 8px',
        borderRadius: 'var(--md-sys-shape-corner-small)',
        border: 'none',
    },
    '.tool-call-indicator-summary-icon': {
        color: 'var(--md-on-surface-variant) !important',
        display: 'flex',
        alignItems: 'center',
    },
    '.tool-call-indicator-summary-icon .iconify': {
        color: 'var(--md-on-surface-variant) !important',
    },
    // Expanded tool output sits on the caption step like the other detail text.
    '.tool-call-detail-value': {
        fontSize: '12px',
    },
});
