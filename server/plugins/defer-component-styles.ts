const componentStyle = /<link rel="stylesheet" href="[^"]*\/_nuxt\/(?!startup\.|stream-markdown\.)[^"]+\.css"[^>]*>/g;
const modulePreload = /<link rel="modulepreload"(?![^>]*\bfetchpriority\s*=)/g;

export function deferComponentStyles(head: string): string {
    return head
        .replace(componentStyle, link => {
            if (link.includes('/themes/') || /\s(?:media|onload|onerror)=/.test(link)) return link;
            const deferred = link.replace(/\s*\/?>$/, ` media="print" data-or3-deferred onload="this.removeAttribute('media')" onerror="this.removeAttribute('media')">`);
            return `${deferred}<noscript>${link}</noscript>`;
        })
        .replace(modulePreload, '$& fetchpriority="low"');
}

export default defineNitroPlugin(nitroApp => {
    if (import.meta.dev) return;
    nitroApp.hooks.hook('render:html', html => {
        html.head = html.head.map(deferComponentStyles);
    });
});
