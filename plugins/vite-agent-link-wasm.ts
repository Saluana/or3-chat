import type { Plugin } from 'vite';

// wasm-bindgen's web loaders provide their imports in memory. In dev,
// even a ?url import puts the raw binary in Vite's module graph. Nuxt's
// warmup then tries to import nonexistent *_bg.js files. Let the browser
// resolve these two sibling files directly while Vite serves the sources.
export function agentLinkWasmPlugin(): Plugin {
    const loader = /\/packages\/agent-link\/iroh-web\/dist\/(iroh|noise)\.js$/;
    return {
        name: 'or3:agent-link-wasm',
        apply: 'serve',
        enforce: 'pre',
        applyToEnvironment: (environment) => environment.config.consumer === 'client',
        transform: {
            filter: { id: loader },
            handler(code, id) {
                const name = loader.exec(id)?.[1];
                if (!name) return;
                const file = `${name}_bg.wasm`;
                const source = `new URL('${file}', import.meta.url)`;
                if (!code.includes(source)) return;
                return {
                    code: code.replace(source, `new URL(/* @vite-ignore */ '${file}', import.meta.url)`),
                    map: null,
                };
            },
        },
    };
}
