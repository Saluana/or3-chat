import { selectorStyles } from '../../_shared/selector-styles';

export const documentsOverrides = {
    'button.document': {
        variant: 'solid',
        color: 'info',
        class: 'text-[var(--md-primary)] dark:text-[var(--md-primary-tint)]',
    },
};

export const documentsStyles = selectorStyles({
    '.document-editor-toolbar': {
        borderBottom: 'var(--md-border-width) solid var(--md-border-color)',
    },
    '.document-editor-shell:not(:last-child)': {
        borderRight: 'var(--md-border-width) solid var(--md-border-color)',
    },
    '.document-editor-shell:not(:first-child)': {
        borderTop:
            'var(--md-border-width) solid var(--md-border-color) !important',
    },
});
