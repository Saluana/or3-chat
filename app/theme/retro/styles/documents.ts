import { selectorStyles } from '../../_shared/selector-styles';

export const documentsOverrides = {
    'button.document': {
        variant: 'solid',
        color: 'info',
        class: 'text-[var(--md-primary-shade)] dark:text-[var(--md-primary-tint)]',
    },
};
const documentReadingFont =
    '"IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const documentCodeFont = '"IBM Plex Mono", ui-monospace, monospace';

export const documentsStyles = selectorStyles({
    '.document-editor-root': {
        fontFamily: 'var(--font-sans)',
    },
    // Keep chrome/UI on the retro face; use the same readable stack as chat for the writing surface.
    '.document-editor-root .document-canvas': {
        fontFamily: `${documentReadingFont} !important`,
    },
    '.document-editor-root .document-title-field textarea': {
        fontFamily: `${documentReadingFont} !important`,
        letterSpacing: '-0.02em',
    },
    '.document-editor-root .document-content': {
        fontFamily: `${documentReadingFont} !important`,
    },
    '.document-editor-root .document-content h1, .document-editor-root .document-content h2, .document-editor-root .document-content h3':
        {
            fontFamily: `${documentReadingFont} !important`,
            letterSpacing: '-0.015em',
        },
    '.document-editor-root .document-content pre, .document-editor-root .document-content code': {
        fontFamily: `${documentCodeFont} !important`,
    },
    '.document-editor-root .editor-topbar': {
        borderBottom: 'var(--md-border-width) solid var(--md-border-color)',
    },
    '.document-editor-root .document-editor-toolbar': {
        borderBottom: 'var(--md-border-width) solid var(--md-border-color)',
        /* Quiet chrome — control shadows live on the buttons themselves. */
        boxShadow: 'none',
    },
    '.document-editor-root .document-inspector': {
        borderLeft: 'var(--md-border-width) solid var(--md-border-color)',
        boxShadow: 'none',
    },
    '.document-editor-root .document-ai-composer': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '3px 3px 0 color-mix(in srgb, var(--md-border-color) 70%, transparent)',
        backdropFilter: 'none',
    },
    '.document-editor-root .toolbar-overflow': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '3px 3px 0 color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
    '.document-editor-root .selection-menu': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '3px 3px 0 color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
    '.document-editor-root .slash-menu': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '3px 3px 0 color-mix(in srgb, var(--md-border-color) 70%, transparent)',
    },
    '.document-editor-root .setting-card': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '2px 2px 0 color-mix(in srgb, var(--md-border-color) 45%, transparent)',
    },
    '.document-editor-root .quick-action-row': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '2px 2px 0 color-mix(in srgb, var(--md-border-color) 35%, transparent)',
    },
    '.document-editor-root .quick-action-fields': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .quick-action-empty': {
        border: 'var(--md-border-width) dashed var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .attachment-chip': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .selection-context': {
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .scope-control [role="tablist"]': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .revision-item': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '2px 2px 0 color-mix(in srgb, var(--md-border-color) 35%, transparent)',
    },
    '.document-editor-root .outline-item': {
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .preview-body': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .outline-empty': {
        border: 'var(--md-border-width) dashed var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    '.document-editor-root .send-button': {
        borderRadius: 'var(--md-border-radius)',
        boxShadow: '2px 2px 0 color-mix(in srgb, var(--md-border-color) 55%, transparent)',
    },
    '.document-editor-root .attachment-button': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
    },
    // Chat container vertical dividers: apply a right border to every chat container except the last one
    '.document-editor-shell:not(:last-child)': {
        borderRight: 'var(--md-border-width) solid var(--md-border-color)',
    },
    // Only add a top border when there are multiple panes: apply to any pane that is not the first child
    '.document-editor-shell:not(:first-child)': {
        borderTop:
            'var(--md-border-width) solid var(--md-border-color) !important',
    },
    '.document-editor-root .document-ai-change-marker': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '1.5rem',
        height: '1.5rem',
        margin: '0.15rem 0.35rem 0.15rem 0',
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        background: 'var(--md-surface)',
        color: 'var(--md-on-surface)',
        boxShadow: '2px 2px 0 color-mix(in srgb, var(--md-border-color) 55%, transparent)',
        fontFamily: 'var(--font-display)',
        fontSize: '0.8rem',
        fontWeight: '700',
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
        margin: '0.75rem 0',
        padding: '0',
        border: '0',
        borderRadius: '0',
        background: 'transparent',
        boxShadow: 'none',
        fontFamily: 'var(--font-sans)',
        fontSize: '0.85rem',
    },
    '.document-editor-root .document-ai-hunk-header': {
        display: 'flex',
        alignItems: 'center',
        gap: '0.5rem',
        minWidth: '0',
        marginBottom: '0.4rem',
    },
    '.document-editor-root .document-ai-hunk-badge': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '1.5rem',
        height: '1.5rem',
        flex: '0 0 auto',
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        background: 'var(--md-primary)',
        color: 'var(--md-on-primary)',
        fontFamily: 'var(--font-display)',
        fontSize: '0.8rem',
        fontWeight: '700',
    },
    '.document-editor-root .document-ai-hunk-title': {
        minWidth: '0',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontFamily: 'var(--font-display)',
        fontSize: '0.9rem',
    },
    '.document-editor-root .document-ai-hunk-body': {
        position: 'relative',
        display: 'grid',
        gap: '0.35rem',
    },
    '.document-editor-root .document-ai-hunk-body.is-collapsed::after': {
        content: '""',
        position: 'absolute',
        left: '0',
        right: '0',
        bottom: '0',
        height: '1.75rem',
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
        gap: '0.4rem',
        alignItems: 'start',
        width: '100%',
        maxWidth: '100%',
        padding: '0.45rem 0.55rem',
        border: '0',
        borderLeft: 'var(--md-border-width) solid transparent',
        borderRadius: '0',
        background: 'transparent',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before': {
        color: 'var(--md-on-surface)',
        background: 'color-mix(in srgb, var(--md-surface) 88%, var(--md-error))',
        borderLeftColor: 'var(--md-error)',
    },
    '.document-editor-root .document-ai-hunk-pane.is-after': {
        color: 'var(--md-on-surface)',
        background: 'color-mix(in srgb, var(--md-surface) 88%, #2f9d6a)',
        borderLeftColor: '#1f7a4d',
    },
    '.document-editor-root .document-ai-hunk-pane-mark': {
        marginTop: '0.05rem',
        fontFamily: 'var(--font-display)',
        fontSize: '0.95rem',
        fontWeight: '700',
        lineHeight: '1',
    },
    '.document-editor-root .document-ai-hunk-pane-stack': {
        display: 'grid',
        gap: '0.1rem',
        minWidth: '0',
    },
    '.document-editor-root .document-ai-hunk-pane-label': {
        fontFamily: 'var(--font-display)',
        fontSize: '0.75rem',
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before .document-ai-hunk-pane-label, .document-editor-root .document-ai-hunk-pane.is-before .document-ai-hunk-pane-mark': {
        color: 'var(--md-error)',
    },
    '.document-editor-root .document-ai-hunk-pane.is-after .document-ai-hunk-pane-label, .document-editor-root .document-ai-hunk-pane.is-after .document-ai-hunk-pane-mark': {
        color: '#1f7a4d',
    },
    '.document-editor-root .document-ai-hunk-pane-text': {
        color: 'var(--md-on-surface)',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        lineHeight: '1.45',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before .document-ai-hunk-pane-text': {
        textDecoration: 'line-through',
        textDecorationColor: 'color-mix(in srgb, var(--md-error) 45%, transparent)',
        opacity: '0.9',
    },
    '.document-editor-root .document-ai-hunk-actions': {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.45rem',
        marginTop: '0.4rem',
    },
    '.document-editor-root .document-ai-hunk-decisions': {
        display: 'flex',
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        gap: '0.35rem',
        marginLeft: 'auto',
    },
    '.document-editor-root .document-ai-hunk-toggle': {
        border: '0',
        borderRadius: '0',
        padding: '0.15rem 0',
        background: 'transparent',
        color: 'var(--md-primary)',
        fontFamily: 'var(--font-display)',
        fontSize: '0.8rem',
        fontWeight: '700',
        cursor: 'pointer',
        textDecoration: 'underline',
        textUnderlineOffset: '0.15em',
    },
    '.document-editor-root .document-ai-hunk-discard': {
        border: 'var(--md-border-width) solid var(--md-border-color)',
        borderRadius: 'var(--md-border-radius)',
        padding: '0.2rem 0.55rem',
        background: 'var(--md-surface)',
        fontFamily: 'var(--font-display)',
        fontSize: '0.8rem',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-accept': {
        border: 'var(--md-border-width) solid #1f7a4d',
        borderRadius: 'var(--md-border-radius)',
        padding: '0.2rem 0.65rem',
        background: '#2f9d6a',
        color: '#ffffff',
        fontFamily: 'var(--font-display)',
        fontSize: '0.8rem',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace': {
        background: 'transparent',
        outline: 'none',
        borderLeft: 'var(--md-border-width) solid var(--md-primary)',
        paddingLeft: '0.55rem',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace.is-active': {
        background: 'color-mix(in srgb, var(--md-primary) 10%, transparent)',
    },
    '.document-editor-root .document-ai-hunk-target.is-delete': {
        background: 'color-mix(in srgb, var(--md-error) 8%, transparent)',
        outline: 'none',
        borderLeft: 'var(--md-border-width) solid var(--md-error)',
        paddingLeft: '0.55rem',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-scope-target.is-block': {
        background: 'transparent',
        outline: 'none',
    },
    '.document-editor-root .document-ai-scope-target.is-selection': {
        background: 'color-mix(in srgb, var(--md-primary) 16%, transparent)',
    },
});
