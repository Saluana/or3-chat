import { documentRules } from '../../_shared/documents-recipes';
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
    ...documentRules(),
    '.document-editor-root .document-editor-toolbar': {
        borderBottom:
            'var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-border-color)',
        // M3 top app bars sit flat (level 0) until content scrolls under them.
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
});
