function activateStyle(link: HTMLLinkElement): Promise<void> {
    return new Promise(resolve => {
        const activate = () => {
            clearTimeout(timeout);
            link.removeEventListener('load', activate);
            link.removeEventListener('error', activate);
            link.removeAttribute('media');
            resolve();
        };
        const timeout = setTimeout(activate, 4000);
        link.addEventListener('load', activate);
        link.addEventListener('error', activate);
        if (link.sheet && Array.from(document.styleSheets).includes(link.sheet)) activate();
    });
}

export default defineNuxtPlugin({
    name: 'or3-deferred-styles',
    enforce: 'pre',
    parallel: false,
    async setup() {
        const links = document.querySelectorAll<HTMLLinkElement>('link[data-or3-deferred][media="print"]');
        await Promise.all(Array.from(links, activateStyle));
    },
});
