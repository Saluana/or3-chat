// Run from the repo root under scripts/compute/heavy-lock.mjs. Use --node for
// a small fake IndexedDB smoke test. Use --base <commit> to swap both modules.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const { values: { base, node } } = parseArgs({ options: { base: { type: 'string' }, node: { type: 'boolean' } } });
const source = readFileSync('app/db/client.ts', 'utf8');
const stores = Object.fromEntries(['threads', 'posts', 'file_meta'].map(key =>
    [key, [...source.matchAll(new RegExp(" " + key + ": '([^']+)'", 'g'))].at(-1)[1]]));
stores.posts += ', explorer_item_key';

// Bundle the real search, Orama and Dexie with a stable synthetic workspace.
const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), contents: `
        import Dexie from 'dexie';
        import { searchDocumentAiMentions } from '~/utils/documents/document-ai-context';
        import { initMentionsIndex, resetIndex, searchMentions } from '~/plugins/ChatMentions/useChatMentions';
        globalThis.measure = (${measure})(Dexie, searchDocumentAiMentions, initMentionsIndex, resetIndex, searchMentions);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'esm',
    alias: { '~': process.cwd() + '/app', '~~': process.cwd() },
    plugins: [{ name: 'workspace', setup(builder) {
        if (base) builder.onLoad({ filter: /(document-ai-context|useChatMentions)\.ts$/ }, ({ path }) => ({
            contents: execFileSync('git', ['show', base + ':' + relative(process.cwd(), path)], { encoding: 'utf8' }),
            loader: 'ts',
        }));
        builder.onResolve({ filter: /^(~\/db\/client|~\/utils\/(errors|chat\/workspace-(access|items))|#imports)$/ },
            () => ({ path: 'shell', namespace: 'shell' }));
        builder.onLoad({ filter: /.*/, namespace: 'shell' }, () => ({ contents: `
            export const getDb = () => globalThis.db, getWorkspaceGeneration = () => 1,
                reportError = e => { throw e }, getActiveWorkspaceId = () => null,
                useRuntimeConfig = () => ({}), captureWorkspaceOperation = null;
        ` }));
    } }],
});

function measure(Dexie, editor, init, reset, chat) {
    return async ({ n, stores }) => {
        const db = globalThis.db = new Dexie('synthetic');
        db.version(1).stores(stores);
        const row = (i, title, t) => ({
            id: String(i).padStart(10, '0'), title, clock: i, deleted: false, created_at: t, updated_at: t,
        });
        await db.threads.bulkAdd(Array.from({ length: n }, (_, i) => ({
            ...row(i, (i === 2 ? 'Zephyr' : 'Design') + ' review for release ' + i, 1700000000 + i * 3000),
            pinned: false, status: 'active', last_message_at: 1700000020 + i * 3000,
        })));
        await db.posts.bulkAdd(Array.from({ length: n / 10 }, (_, i) => {
            const doc = row(i, 'Planning notes ' + i, 1700000000 + i * 30000);
            return { ...doc, postType: 'doc', explorer_item_key: ['active', 'document', doc.updated_at, doc.title, doc.id],
                content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph',
                    content: [{ type: 'text', text: 'Planning notes. '.repeat(1024) }] }] }) };
        }));
        reset();
        await init();
        const prompt = query => editor(query, {
            documentsEnabled: true, conversationsEnabled: true, currentDocumentId: 'external',
        });
        for (const [label, search, expected] of [
            ['editorHit', () => prompt('zephyr'), 1], ['substring', () => prompt('ephy'), 1],
            ['editorMiss', () => prompt('zzyzx'), 0], ['chatMiss', () => chat('zzyzx'), 0],
        ]) {
            const times = [];
            for (let i = 0; i < 5; i++) {
                const start = performance.now();
                const result = await search();
                times.push(+(performance.now() - start).toFixed(3));
                if (result.length !== expected) throw Error(label);
            }
            // Measure reads separately to avoid timing the instrumentation.
            let reads = 0;
            const count = row => { reads++; return row; };
            for (const table of [db.threads, db.posts]) table.hook('reading', count);
            await search();
            for (const table of [db.threads, db.posts]) table.hook('reading').unsubscribe(count);
            console.log(JSON.stringify({ n, label, times, reads }));
        }
        reset();
        await db.delete();
    };
}

if (node) {
    await import('fake-indexeddb/auto');
    globalThis.window = new EventTarget();
    await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
    await globalThis.measure({ n: 100, stores });
} else {
    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch();
    try {
        console.log(browser.version());
        const page = await browser.newPage();
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!DOCTYPE html><body></body>' }));
        await page.goto('https://synthetic.invalid/');
        page.on('console', message => console.log(message.text()));
        await page.addScriptTag({ type: 'module', content: outputFiles[0].text });
        await page.waitForFunction(() => !!globalThis.measure);
        const cdp = await page.context().newCDPSession(page);
        for (const [n, rate, offline] of [[100, 1, false], [10000, 1, false], [10000, 1, true], [10000, 4, false]]) {
            await page.context().setOffline(offline);
            await cdp.send('Emulation.setCPUThrottlingRate', { rate });
            console.log({ n, rate, offline });
            await page.evaluate(args => globalThis.measure(args), { n, stores });
        }
    } finally { await browser.close(); }
}
