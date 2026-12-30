import type { Plugin } from 'vite';

// wasm-bindgen's web loaders provide their imports in memory. In dev, Vite
// adds new URL() assets to the module graph and Nuxt warms them as modules,
// generating imports of nonexistent *_bg.js files. Keep the URL explicit.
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
                    code: code.replace(source, 'wasmUrl') + `\nimport wasmUrl from './${file}?url';\n`,
                    map: null,
                };
            },
        },
    };
}
