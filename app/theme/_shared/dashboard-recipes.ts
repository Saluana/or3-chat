export function dashboardButtons({
    gallery = 'bg-black/10! backdrop-blur-md! hover:bg-black/20! active:bg-black/30! flex items-center justify-center border-0 rounded-full',
    danger = 'text-[var(--md-error)] hover:bg-[var(--md-error)]/10 active:bg-[var(--md-error)]/15 border-0',
    logout = 'z-[30] ring-0! border-0! rounded-[var(--md-border-radius-large,var(--md-border-radius))] bg-[var(--md-surface)] shadow-lg text-[14px]!',
    viewer = 'border-0',
} = {}) {
    const remove = { color: 'neutral' as const, ui: { base: danger } };
    return {
        ...(viewer ? { 'button.image-viewer': { class: viewer } } : {}),
        'selectmenu#dashboard.workspace.logout-policy': { class: 'w-full', ui: { content: logout } },
        'button#images.gallery.download': { class: gallery },
        'button#images.gallery.copy': { class: gallery },
        'button#images.delete': remove,
        'button#images.delete-selection': remove,
    };
}
