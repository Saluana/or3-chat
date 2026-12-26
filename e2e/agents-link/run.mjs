// Run with Node 24 on macOS. The relay and Playwright browsers are installed separately. `docker` runs our own relay setup.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { siteStack, stopAll } from './stack.mjs';
import { journey } from './journey.mjs';
import { backUp, scan } from './privacy.mjs';

process.umask(0o077);
const [, , binary, output, selected] = process.argv;
assert.ok(binary, 'Usage: node e2e/agents-link/run.mjs /path/to/iroh-relay|docker [output directory]');
const modes = ['chromium-passkey', 'chromium-pin', 'webkit-pin'].filter((mode) => !selected || mode === selected);
assert.ok(modes.length, 'Select chromium-passkey, chromium-pin or webkit-pin');
const out = resolve(output || 'test-results/agents-link');
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, 'temp-'));
const report = {};
const markers = {};
let cleanup;
function close() {
    return (cleanup ??= stopAll().finally(() => rmSync(dir, { recursive: true, force: true })));
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => {
        void close().finally(() => process.exit(130));
    });

try {
    const site = await siteStack(dir, binary);
    const dataDir = join(dir, 'site');
    if (site.relay) {
        const stranger = randomBytes(32).toString('hex');
        assert.equal(site.relay.asks(stranger), 403, 'A stranger may not use the relay');
        assert.equal(site.relay.asks(stranger, 'x'.repeat(64)), 401, 'Another relay may not ask');
        console.log('The relay asks OR3, and strangers are refused');
    }
    const live = [];
    let server = site.server;
    async function restart(during) {
        live.push(scan(dataDir, markers));
        await server.stop();
        try {
            const offline = await fetch(site.origin + '/api/health').catch(() => null);
            assert.equal(offline, null, 'The site is still up');
            await during();
        } finally {
            server = await site.start();
        }
    }
    for (const mode of modes) {
        console.log('Starting', mode);
        const result = (report[mode] = { ms: {}, passed: [] });
        try {
            await journey({ ...site, dir, out, mode, result, markers, restart });
            result.ok = true;
        } catch (error) {
            process.exitCode = 1;
            result.ok = false;
            result.error = error.message
                .split('#')[0]
                .slice(0, 500)
                .replace(/\d{3}\s?\d{3}/g, '[digits]');
            console.error(
                mode,
                result.error,
                error.stack.split('\n').find((line) => line.includes('journey.mjs:')),
            );
        }
        writeFileSync(join(out, 'results.json'), JSON.stringify(report, null, 2));
    }
    await stopAll();
    await backUp(dataDir);
    const privacy = scan(dataDir, markers);
    writeFileSync(join(out, 'privacy.json'), JSON.stringify({ markers, live, ...privacy }, null, 2));
    console.log('Final privacy hits', privacy.hits);
    assert.ok(
        [...live, privacy].every((record) => record.hits.every((hit) => hit.field === 'control')),
        'Agent content reached the site or relay',
    );
    for (const mode of modes) {
        const found = privacy.hits.filter((hit) => hit.mode === mode && hit.field === 'control');
        assert.ok(
            found.some((hit) => /^chats\.sqlite(-wal)?$/.test(hit.file)),
            'Missing control in site DB',
        );
        assert.ok(
            found.some((hit) => hit.file === 'chats.sqlite.backup'),
            'Missing control in backup',
        );
    }
} finally {
    await close();
}
