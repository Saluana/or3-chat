import { chatButtons, chatRules } from '../../_shared/chat-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const chatOverrides = {
    ...chatButtons(),
    // Use full-strength ink for enabled message actions.
    // Disabled actions (retry/branch/edit while a reply streams) dim and take no hover
    // fill, so they read as unavailable rather than as filled buttons.
    'button.message': {
        class: 'flex items-center justify-center bg-transparent disabled:bg-transparent aria-disabled:bg-transparent disabled:hover:bg-transparent aria-disabled:hover:bg-transparent disabled:active:bg-transparent disabled:opacity-40 aria-disabled:opacity-40 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    'button#message.reasoning-toggle': {
        class: 'flex items-center justify-center bg-transparent text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] border-0 rounded-[var(--md-border-radius-small,var(--md-border-radius))]',
    },
    'div#message.user-container': {
        class: 'px-4! py-3! bg-[var(--md-surface-hover)] rounded-[var(--liquid-glass-radius-xl,20px)]',
    },
};

export const chatCssSelectors = selectorStyles({
    ...chatRules(),
    '.cm-action-group': {
        backgroundColor: 'color-mix(in srgb, var(--md-surface) 88%, transparent)',
        border: '0',
        boxShadow: 'none',
    },
});
