import { reviewRules } from '../../_shared/documents-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const documentsOverrides = {
    'button.document': {
        // Carbon ghost icon button: $icon-primary, $background-hover fill.
        class: 'bg-transparent text-[color:var(--cds-icon-primary)]! opacity-100! hover:bg-[var(--cds-background-hover)] active:bg-[var(--cds-background-active)] aria-pressed:outline-none! border-0',
    },
};
export const documentsStyles = selectorStyles({
    '.document-editor-root': {
        fontFamily: 'var(--font-sans)',
    },
    '.document-editor-root .editor-topbar': {
        borderBottom: '1px solid var(--cds-border-subtle-00)',
    },
    '.document-editor-root .document-editor-toolbar': {
        // Carbon toolbar: 48px, flush controls, one $border-subtle seam.
        borderBottom: '1px solid var(--cds-border-subtle-00)',
        boxShadow: 'none',
        minHeight: '48px',
        paddingBlock: '0',
    },
    '.document-editor-root .document-inspector': {
        borderLeft: '1px solid var(--cds-border-subtle-00)',
        boxShadow: 'none',
    },
    // The chat composer's prompt field: $field-01, $border-strong rule, 2px inset $focus.
    '.document-editor-root .document-ai-composer': {
        padding: '0',
        border: '0',
        borderBottom: '1px solid var(--cds-border-strong-01)',
        borderRadius: '0',
        background: 'var(--cds-field-01)',
        boxShadow: 'none',
        backdropFilter: 'none',
        outline: '2px solid transparent',
        outlineOffset: '-2px',
    },
    '.document-editor-root .document-ai-composer:focus-within': {
        outlineColor: 'var(--cds-focus)',
    },
    '.document-editor-root .toolbar-overflow': {
        padding: '0',
        gap: '0',
        border: '0',
        borderRadius: '0',
        background: 'var(--cds-layer-01)',
        boxShadow: '0 2px 6px var(--cds-shadow)',
    },
    '.document-editor-root .selection-menu': {
        padding: '0',
        gap: '0',
        border: '0',
        borderRadius: '0',
        background: 'var(--cds-layer-01)',
        boxShadow: '0 2px 6px var(--cds-shadow)',
    },
    '.document-editor-root .slash-menu': {
        padding: '0',
        border: '0',
        borderRadius: '0',
        background: 'var(--cds-layer-01)',
        boxShadow: '0 2px 6px var(--cds-shadow)',
    },
    '.document-editor-root .setting-card': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
        boxShadow: 'none',
    },
    '.document-editor-root .quick-action-row': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
        boxShadow: 'none',
    },
    '.document-editor-root .quick-action-fields': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
    },
    '.document-editor-root .quick-action-empty': {
        border: '1px dashed var(--cds-border-strong-01)',
        borderRadius: '0',
    },
    '.document-editor-root .attachment-chip': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
    },
    '.document-editor-root .selection-context': {
        borderRadius: '0',
    },
    '.document-editor-root .scope-control [role="tablist"]': {
        border: '0',
        borderRadius: '0',
    },
    '.document-editor-root .revision-item': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
        boxShadow: 'none',
    },
    '.document-editor-root .outline-item': {
        borderRadius: '0',
    },
    '.document-editor-root .preview-body': {
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '0',
    },
    '.document-editor-root .outline-empty': {
        border: '1px dashed var(--cds-border-strong-01)',
        borderRadius: '0',
    },
    '.document-editor-root .send-button': {
        borderRadius: '0',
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
        border: '1px solid var(--cds-border-subtle-01)',
        borderRadius: '999px',
        background: 'var(--md-surface)',
        color: 'var(--md-on-surface-variant)',
        boxShadow: 'none',
        fontFamily: 'var(--font-sans)',
        fontSize: '12px',
        fontWeight: '600',
        cursor: 'pointer',
    },
    ...reviewRules(),
    '.document-editor-root .document-ai-hunk-pane.is-before': {
        color: 'var(--md-on-surface)',
        background: 'var(--cds-notification-background-error)',
        borderLeftColor: 'var(--md-error)',
    },
    '.document-editor-root .document-ai-hunk-pane.is-after': {
        color: 'var(--md-on-surface)',
        background: 'var(--cds-notification-background-success)',
        borderLeftColor: 'var(--cds-support-success)',
    },
    '.document-editor-root .document-ai-hunk-pane.is-before .document-ai-hunk-pane-text': {
        textDecoration: 'line-through',
        textDecorationColor: 'var(--cds-support-error)',
        opacity: '0.9',
    },
    '.document-editor-root .document-ai-hunk-toggle': {
        border: '0',
        borderRadius: '0',
        padding: '4px 0',
        background: 'transparent',
        color: 'var(--cds-link-primary)',
        fontSize: '12px',
        cursor: 'pointer',
    },
    // Carbon small buttons: tertiary to discard, primary to accept.
    '.document-editor-root .document-ai-hunk-discard': {
        minHeight: '32px',
        border: '1px solid var(--cds-button-tertiary)',
        borderRadius: '0',
        padding: '0 15px',
        background: 'transparent',
        color: 'var(--cds-button-tertiary)',
        fontSize: '14px',
        letterSpacing: '0.16px',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-discard:hover': {
        background: 'var(--cds-button-tertiary-hover)',
        color: 'var(--cds-text-inverse)',
    },
    '.document-editor-root .document-ai-hunk-accept': {
        minHeight: '32px',
        border: '0',
        borderRadius: '0',
        padding: '0 16px',
        background: 'var(--cds-button-primary)',
        color: 'var(--cds-text-on-color)',
        fontSize: '14px',
        letterSpacing: '0.16px',
        cursor: 'pointer',
    },
    '.document-editor-root .document-ai-hunk-accept:hover': {
        background: 'var(--cds-button-primary-hover)',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace': {
        background: 'transparent',
        borderRadius: '0',
        boxShadow: 'none',
        borderLeft: '2px solid var(--cds-border-interactive)',
        paddingLeft: '8px',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-hunk-target.is-replace.is-active': {
        background: 'var(--cds-layer-01)',
        borderLeftColor: 'var(--md-primary)',
    },
    '.document-editor-root .document-ai-hunk-target.is-delete': {
        background: 'var(--cds-notification-background-error)',
        borderRadius: '0',
        boxShadow: 'none',
        borderLeft: '2px solid var(--cds-support-error)',
        paddingLeft: '8px',
        marginLeft: '0',
    },
    '.document-editor-root .document-ai-scope-target.is-block': {
        background: 'transparent',
        borderRadius: '0',
        boxShadow: 'none',
    },
    '.document-editor-root .document-ai-scope-target.is-selection': {
        background: 'var(--cds-highlight)',
        borderRadius: '0',
    },
});
