// @vitest-environment node
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { agentLinkWasmPlugin } from '../../../plugins/vite-agent-link-wasm';

it('keeps both wasm-bindgen binaries out of the Nuxt dev warmup graph', async () => {
    const server = await createServer({
        root: resolve(import.meta.dirname, '../../..'),
        configFile: false,
        envDir: false,
        server: { middlewareMode: true, watch: null, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
        plugins: [agentLinkWasmPlugin()],
    });
    try {
        const client = server.environments.client;
        for (const name of ['iroh', 'noise']) {
            const path = `/packages/agent-link/iroh-web/dist/${name}`;
            const result = await client.transformRequest(`${path}.js`);
            const loader = await client.moduleGraph.getModuleByUrl(`${path}.js`);
            expect(result?.code).toContain(`new URL(/* @vite-ignore */ '${name}_bg.wasm', import.meta.url)`);
            const urls = Array.from(loader!.importedModules, (mod) => mod.url);
            expect(urls.some((url) => url.includes(`${name}_bg.wasm`))).toBe(false);
        }
    } finally {
        await server.close();
    }
});
