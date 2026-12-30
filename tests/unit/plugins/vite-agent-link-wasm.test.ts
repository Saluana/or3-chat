// @vitest-environment node
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { agentLinkWasmPlugin } from '../../../plugins/vite-agent-link-wasm';

it('keeps both wasm-bindgen binaries as URL assets during Nuxt dev warmup', async () => {
    const server = await createServer({
        root: resolve(import.meta.dirname, '../../..'),
        configFile: false,
        envFile: false,
        server: { middlewareMode: true, watch: null, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
        plugins: [agentLinkWasmPlugin()],
    });
    try {
        const client = server.environments.client;
        for (const name of ['iroh', 'noise']) {
            const path = `/packages/agent-link/iroh-web/dist/${name}`;
            await client.transformRequest(`${path}.js`);
            const loader = await client.moduleGraph.getModuleByUrl(`${path}.js`);
            const urls = Array.from(loader!.importedModules, (mod) => mod.url);
            expect(urls).toContain(`${path}_bg.wasm?url`);
            expect(urls).not.toContain(`${path}_bg.wasm`);
            const asset = await client.transformRequest(`${path}_bg.wasm?url`);
            expect(asset?.code).toContain(`export default "${path}_bg.wasm"`);
        }
    } finally {
        await server.close();
    }
});
