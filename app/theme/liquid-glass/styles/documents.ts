import { documentRules } from '../../_shared/documents-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const documentsOverrides = {
    'button.document': {
        class: 'bg-[var(--md-surface-hover)] hover:bg-[var(--md-surface-active)] border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
};
export const documentsStyles = selectorStyles({
    ...documentRules(),
    '.document-editor-root .document-editor-toolbar': {
        boxShadow: 'var(--app-elevation-low)',
    },
    '.document-editor-root .document-inspector': {
        boxShadow: 'none',
    },
    // Same outline and focus ring as the liquid-glass chat composer.
    '.document-editor-root .document-ai-composer': {
        borderRadius: 'var(--chat-composer-border-radius, 28px)',
        boxShadow: 'var(--app-elevation-medium)',
    },
    '.document-editor-root .outline-empty': {
        borderRadius: 'var(--md-border-radius-large)',
    },
});
