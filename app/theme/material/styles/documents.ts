import { selectorStyles } from '../../_shared/selector-styles';

export const documentsOverrides = {
    'button.document': {
        class: 'bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)] hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-secondary-container)_8%,var(--md-sys-color-secondary-container))] border-0 rounded-full',
    },
    // Formatting toolbar: M3 toggle icon buttons. Off is a standard icon
    // button; on fills with secondary-container.
    'button#document.toolbar': {
        class: 'rounded-full! border-0 text-[var(--md-sys-color-on-surface-variant)]',
        inactiveClass:
            'bg-transparent! hover:bg-[var(--m3-state-hover)]! active:bg-[var(--m3-state-pressed)]!',
        activeClass:
            'bg-[var(--md-sys-color-secondary-container)]! text-[var(--md-sys-color-on-secondary-container)]! hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-secondary-container)_8%,var(--md-sys-color-secondary-container))]!',
    },
};
export const documentsStyles = selectorStyles({
    '.document-editor-root': {
        fontFamily: 'var(--font-sans)',
    },
    '.document-editor-root .editor-topbar': {
        borderBottom: 'var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-border-color)',
    },
    '.document-editor-root .document-editor-toolbar': {
        borderBottom:
            'var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-border-color)',
        // M3 top app bars sit flat (level 0) until content scrolls under them.
        boxShadow: 'none',
    },
    '.document-editor-root .document-inspector': {
        borderLeft:
            'var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 70%, transparent)',
        boxShadow: 'none',
    },
    // Same container as the Material chat composer.
    '.document-editor-root .document-ai-composer': {
        border: '0',
        borderRadius: 'var(--md-sys-shape-corner-extra-large)',
        backgroundColor: 'var(--md-sys-color-surface-container-high)',
        boxShadow: 'none',
        transition: 'box-shadow var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard)',
    },
    '.document-editor-root .document-ai-composer:focus-within': {
        boxShadow: 'var(--md-sys-elevation-level1)',
    },
    '.document-editor-root .toolbar-overflow': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius-large, var(--md-border-radius))',
        boxShadow: 'var(--app-elevation-high)',
    },
    '.document-editor-root .selection-menu': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius-large, var(--md-border-radius))',
        boxShadow: 'var(--app-elevation-high)',
    },
    '.document-editor-root .slash-menu': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius-large)',
        boxShadow: 'var(--app-elevation-high)',
    },
    '.document-editor-root .setting-card': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 10%, transparent)',
        borderRadius: 'var(--md-border-radius-large)',
        boxShadow: 'none',
    },
    '.document-editor-root .quick-action-row': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 10%, transparent)',
        borderRadius: 'var(--md-border-radius-large)',
        boxShadow: 'none',
    },
    '.document-editor-root .quick-action-fields': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 8%, transparent)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .quick-action-empty': {
        border: '1px dashed color-mix(in srgb, var(--md-on-surface) 14%, transparent)',
        borderRadius: 'var(--md-border-radius-large)',
    },
    '.document-editor-root .attachment-chip': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 10%, transparent)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .selection-context': {
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .scope-control [role="tablist"]': {
        border: '0',
        borderRadius: '999px',
    },
    '.document-editor-root .revision-item': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 10%, transparent)',
        borderRadius: 'var(--md-border-radius-large)',
        boxShadow: 'var(--app-elevation-low)',
    },
    '.document-editor-root .outline-item': {
        borderRadius: 'var(--md-border-radius-small)',
    },
    '.document-editor-root .preview-body': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 10%, transparent)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .outline-empty': {
        border: '1px dashed color-mix(in srgb, var(--md-on-surface) 14%, transparent)',
        borderRadius: 'var(--md-border-radius-large)',
    },
    '.document-editor-root .send-button': {
        borderRadius: '999px',
        boxShadow: 'none',
    },
    '.document-editor-shell:not(:last-child)': {
        borderRight: '1px solid var(--md-border-color)',
    },
    '.document-editor-shell:not(:first-child)': {
        borderTop: '1px solid var(--md-border-color) !important',
    },
    '.document-editor-root .document-ai-change-marker': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '24px',
        height: '24px',
        margin: '2px 8px 2px 0',
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 14%, transparent)',
        borderRadius: '999px',
        background: 'var(--md-surface)',
        color: 'var(--md-on-surface-variant)',
        boxShadow: 'var(--app-elevation-low)',
        fontFamily: 'var(--font-sans)',
        fontSize: '12px',
        fontWeight: '600',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-change-marker.is-active': {
        borderColor: 'var(--md-primary)',
        background: 'var(--md-primary)',
        color: 'var(--md-on-primary)',
    },
    '.document-editor-root .document-ai-hunk': {
        boxSizing: 'border-box',
        display: 'block',
        width: '100%',
        maxWidth: '100%',
        margin: '12px 0',
        padding: '0',
        border: '0',
        borderRadius: '0',
        background: 'transparent',
        boxShadow: 'none',
        fontFamily: 'var(--font-sans)',
        fontSize: '14px',
    },
    '.document-editor-root .document-ai-hunk-header': {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        minWidth: '0',
        marginBottom: '8px',
    },
    '.document-editor-root .document-ai-hunk-badge': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '24px',
        height: '24px',
        flex: '0 0 auto',
        borderRadius: '999px',
        background: 'var(--md-primary)',
        color: 'var(--md-on-primary)',
        fontSize: '12px',
        fontWeight: '600',
    },
    '.document-editor-root .document-ai-hunk-title': {
        minWidth: '0',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: '14px',
        fontWeight: '600',
    },
    '.document-editor-root .document-ai-hunk-body': {
        position: 'relative',
        display: 'grid',
        gap: '4px',
    },
    '.document-editor-root .document-ai-hunk-body.is-collapsed::after': {
        content: '""',
        position: 'absolute',
        left: '0',
        right: '0',
        bottom: '0',
        height: '28px',
        pointerEvents: 'none',
        background: 'linear-gradient(to bottom, transparent, var(--md-surface))',
    },
    '.document-editor-root .document-ai-hunk-body.is-expanded': {
        maxHeight: 'none',
        overflow: 'visible',
    },
    '.document-editor-root .document-ai-hunk-pane': {
        boxSizing: 'border-box',
        display: 'grid',
        gridTemplateColumns: 'auto minmax(0, 1fr)',
        gap: '8px',
        alignItems: 'start',
        width: '100%',
        maxWidth: '100%',
        padding: '8px 12px',
        borderRadius: '0',
        border: '0',
        borderLeft: '3px solid transparent',
        background: 'transparent',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before': {
        color: 'var(--md-on-surface)',
        background: 'color-mix(in srgb, var(--md-surface) 92%, var(--md-error))',
        borderLeftColor: 'var(--md-error)',
    },
    '.document-editor-root .document-ai-hunk-pane.is-after': {
        color: 'var(--md-on-surface)',
        background: 'color-mix(in srgb, var(--md-surface) 92%, var(--md-success, var(--md-primary)))',
        borderLeftColor: 'var(--md-success, var(--md-primary))',
    },
    '.document-editor-root .document-ai-hunk-pane-mark': {
        color: 'var(--md-on-surface)',
        marginTop: '0',
        fontSize: '14px',
        fontWeight: '600',
        lineHeight: '1',
    },
    '.document-editor-root .document-ai-hunk-pane-stack': {
        display: 'grid',
        gap: '4px',
        minWidth: '0',
    },
    '.document-editor-root .document-ai-hunk-pane-label': {
        color: 'var(--md-on-surface)',
        fontSize: '12px',
        fontWeight: '600',
        letterSpacing: 'normal',
        textTransform: 'none',
    },
    '.document-editor-root .document-ai-hunk-pane-text': {
        color: 'var(--md-on-surface)',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        lineHeight: '20px',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before .document-ai-hunk-pane-text': {
        textDecoration: 'line-through',
        textDecorationColor: 'color-mix(in srgb, #a54848 40%, transparent)',
        opacity: '0.9',
    },
    '.document-editor-root .document-ai-hunk-actions': {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        marginTop: '8px',
    },
    '.document-editor-root .document-ai-hunk-decisions': {
        display: 'flex',
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        gap: '8px',
        marginLeft: 'auto',
    },
    '.document-editor-root .document-ai-hunk-toggle': {
        border: '0',
        borderRadius: '0',
        padding: '4px 0',
        background: 'transparent',
        color: 'var(--md-primary)',
        fontSize: '12px',
        fontWeight: '600',
        cursor: 'pointer',
        textDecoration: 'underline',
        textUnderlineOffset: '0.15em',
    },
    '.document-editor-root .document-ai-hunk-discard': {
        border: '1px solid color-mix(in srgb, var(--md-on-surface) 14%, transparent)',
        borderRadius: '999px',
        padding: '4px 12px',
        background: 'var(--md-surface)',
        color: 'var(--md-on-surface)',
        fontSize: '12px',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-accept': {
        border: '0',
        borderRadius: '999px',
        padding: '4px 12px',
        background: '#2f9d6a',
        color: '#ffffff',
        fontSize: '12px',
        fontWeight: '600',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace': {
        background: 'transparent',
        borderRadius: '0',
        boxShadow: 'none',
        borderLeft: '2px solid color-mix(in srgb, var(--md-primary) 55%, transparent)',
        paddingLeft: '8px',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace.is-active': {
        background: 'color-mix(in srgb, var(--md-primary) 5%, transparent)',
        borderLeftColor: 'var(--md-primary)',
    },
    '.document-editor-root .document-ai-hunk-target.is-delete': {
        background: 'color-mix(in srgb, #e85d5d 6%, transparent)',
        borderRadius: '0',
        boxShadow: 'none',
        borderLeft: '2px solid color-mix(in srgb, #e85d5d 70%, transparent)',
        paddingLeft: '8px',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-scope-target.is-block': {
        background: 'transparent',
        borderRadius: '0',
        boxShadow: 'none',
    },
    '.document-editor-root .document-ai-scope-target.is-selection': {
        background: 'color-mix(in srgb, var(--md-tertiary, var(--md-primary)) 12%, transparent)',
        borderRadius: '2px',
    },
});
