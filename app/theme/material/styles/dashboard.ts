import { selectorStyles } from '../../_shared/selector-styles';

const galleryButtons =
    'bg-black/10! backdrop-blur-md! hover:bg-black/20! active:bg-black/30! flex items-center justify-center border-0 rounded-full';
const destructiveOutlineButton = {
    color: 'neutral' as const,
    ui: {
        base: 'text-[var(--md-error)] hover:bg-[var(--md-error)]/10 active:bg-[var(--md-error)]/15 border-0',
    },
};

export const dashboardOverrides = {
    'button.image-viewer': {
        class: 'border-0',
    },
    'selectmenu#dashboard.workspace.logout-policy': {
        class: 'w-full',
        ui: {
            content:
                'z-[30] ring-0! border-0! rounded-[var(--md-sys-shape-corner-extra-small)] bg-[var(--md-sys-color-surface-container)] shadow-[var(--md-sys-elevation-level2)] text-[14px]!',
        },
    },
    'button#images.gallery.download': {
        class: galleryButtons,
    },
    'button#images.gallery.copy': {
        class: galleryButtons,
    },
    'button#images.delete': destructiveOutlineButton,
    'button#images.delete-selection': destructiveOutlineButton,
};
export const dashboardStyles = selectorStyles({
    // Same surface as the app's navigation rail (see styles/sidebar.ts); M3
    // separates surfaces by tone, not dividers.
    '#dashboard-sidebar': {
        backgroundColor: 'var(--m3-rail-bg)',
        borderRight: '0',
    },
    '.dashboard-page-scroll': {
        backgroundColor: 'var(--md-sys-color-surface) !important',
    },
    // Plugin launchers: tonal (secondary-container) tiles with large corners.
    '.dashboard-plugin-icon-button': {
        border: '0',
        borderRadius: 'var(--md-sys-shape-corner-large) !important',
        backgroundColor: 'var(--md-sys-color-secondary-container)',
        color: 'var(--md-sys-color-on-secondary-container)',
        transition: 'background-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard)',
    },
    '.dashboard-plugin-icon-button:hover': {
        backgroundColor: 'color-mix(in srgb, var(--md-sys-color-on-secondary-container) 8%, var(--md-sys-color-secondary-container))',
    },
    '.dashboard-plugin-icon-button:active': {
        backgroundColor: 'color-mix(in srgb, var(--md-sys-color-on-secondary-container) 10%, var(--md-sys-color-secondary-container))',
    },
    // M3 outlined card: surface, 1dp outline-variant, 12dp corners, level 0.
    '.section-card': {
        backgroundColor: 'var(--md-sys-color-surface)',
        border: '1px solid var(--md-sys-color-outline-variant) !important',
        borderRadius: 'var(--md-sys-shape-corner-medium) !important',
        padding: '16px',
        boxShadow: 'none',
        minWidth: '0',
        maxWidth: '100%',
        boxSizing: 'border-box',
    },
});
