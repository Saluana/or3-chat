import { defineNitroPlugin } from 'nitropack/runtime';

// Nuxt 4.7 collects every CSS URL in Vite's SSR graph, including both the
// ?url imports in theme-manifest.ts and their underlying stylesheets. Only
// OR3's tagged theme links should participate in the cascade.
export function stripGlobalThemeStyles(head: string): string {
    return head.replace(
        /<link rel="stylesheet" href="\/_nuxt\/theme\/[^"?]+\.css(?:\?url)?" crossorigin>/g,
        ''
    );
}

export default defineNitroPlugin(app => {
    if (!import.meta.dev) return;
    app.hooks.hook('render:html', html => {
        html.head = html.head.map(stripGlobalThemeStyles);
    });
});
