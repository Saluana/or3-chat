import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The agent inbox is ahead of the host's published SQLite pin. Check the
 * actual artifact, since the local provider version alone cannot identify it. */
export async function loadInboxSqlite(root: string) {
    const runtime = resolve(root, 'dist/runtime/server');
    const migrations = ['041_inbox_read_time.js', '042_agent_tools.js'];
    const store = resolve(runtime, 'mcp/store.js');
    if (!existsSync(store) || migrations.some(file => !existsSync(resolve(runtime, 'db/migrations', file)))) {
        throw new Error(`Build the matching or3-provider-sqlite checkout at ${root} with inbox migrations 041 and 042.`);
    }
    const module = await import(/* @vite-ignore */ pathToFileURL(store).href) as {
        createInboxStore(db?: object): object;
    };
    // The factory only captures the connection. Never open an application DB.
    const probe = module.createInboxStore({});
    for (const method of ['cancelSetup', 'museSignal', 'queuedMuse', 'renewMuse', 'replyOnce', 'claimMuse', 'museRecovery', 'retryMuse'] as const) {
        if (typeof Reflect.get(probe, method) !== 'function') {
            throw new Error(`SQLite at ${root} lacks ${method}. Rebuild the matching or3-provider-sqlite checkout.`);
        }
    }
    return module;
}

export async function buildInboxSqlite(root: string, build: (cwd: string, name: string) => Promise<void>) {
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { name?: string };
    if (pkg.name !== 'or3-provider-sqlite') throw new Error(`Expected or3-provider-sqlite at ${root}.`);
    await build(root, pkg.name);
    const entry = resolve(root, 'dist/module.mjs');
    if (!existsSync(entry)) throw new Error(`Missing SQLite Nuxt module at ${entry}.`);
    await loadInboxSqlite(root);
    return entry;
}
