import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { agentSearchPath } from '../../src/catalog/agent-path.ts';
import { installMacApp, saveImage } from '../../src/install/openclaw-mac.ts';
import { createOpenClawInstaller } from '../../src/install/openclaw.ts';
import { findOwnProgram, installContext, SENTENCES } from '../../src/install/shared.ts';
import { sandbox, type Sandbox } from './helpers.ts';

describe('OpenClaw for Mac', () => {
    let box: Sandbox;
    beforeEach(() => { box = sandbox(); });
    afterEach(() => box.cleanup());
    const signal = new AbortController().signal;
    const image = { url: '', bytes: 4, sha256: createHash('sha256').update('1234').digest('hex') };
    async function* parts(...values: string[]) {
        for (const value of values) yield Buffer.from(value);
    }

    it('measures the transfer and rejects wrong, short and oversized downloads', async () => {
        const progress: number[] = [];
        await saveImage(parts('1', '234'), path.join(box.home, 'ok'), r => progress.push(r.progress!), signal, image);
        assert.deepEqual(progress, [0.25, 1]);
        for (const value of ['abcd', '12', '12345']) {
            await assert.rejects(saveImage(parts(value), path.join(box.home, value), () => {}, signal, image),
                { message: SENTENCES.checksum });
        }
    });

    it('cancels a transfer before it can be mounted', async () => {
        const controller = new AbortController();
        await assert.rejects(saveImage(parts('1', '234'), path.join(box.home, 'partial'), () => controller.abort(),
            controller.signal, image), { name: 'AbortError' });
    });

    it('reuses an installed app only after verification and prefers a user CLI', async () => {
        const ctx = installContext({ env: box.env, installOpenClawApp: true });
        const app = path.join(box.home, 'Applications/OpenClaw.app');
        const cli = path.join(app, 'Contents/Resources/runtime/lib/node_modules/openclaw/openclaw.mjs');
        fs.mkdirSync(path.dirname(cli), { recursive: true });
        fs.writeFileSync(cli, '', { mode: 0o755 });
        assert.equal((await createOpenClawInstaller(ctx.options).plan(signal))?.kind, 'hand_over');
        await assert.rejects(installMacApp(ctx, () => {}, signal,
            async () => ({ code: 1, stdout: '', stderr: '' })), /verify/);
        assert.equal(fs.existsSync(ctx.agentsDir), false);
        const commands: string[] = [];
        const target = await installMacApp(ctx, () => {}, signal, async (cmd) => {
            commands.push(cmd);
            return { code: 0, stdout: '', stderr: '' };
        });
        assert.equal(target, app);
        assert.deepEqual(commands, ['/usr/bin/codesign', '/usr/sbin/spctl']);
        ctx.env.PATH = agentSearchPath({ env: box.env, homeDir: box.home });
        assert.equal(fs.realpathSync(findOwnProgram(ctx, 'openclaw')!), cli);
        const own = path.join(box.bin, 'openclaw');
        fs.writeFileSync(own, '', { mode: 0o755 });
        assert.equal(findOwnProgram(ctx, 'openclaw'), own);
    });
});

it('opens only the verified local setup page for the expected gateway', async () => {
    const { setupUrl } = await import('../../src/install/openclaw-runtime.ts');
    for (const browserUrl of ['https://example.com/', 'http://localhost:18790/', 'file:///app',
        'http://localhost:18789@example.com/', 'http://user@localhost:18789/']) {
        assert.throws(() => setupUrl(JSON.stringify({ ok: true, tokenIncluded: false, browserUrl }), 18789), /setup/);
    }
    assert.throws(() => setupUrl('not json', 18789), /setup/);
    assert.throws(() => setupUrl(JSON.stringify({ok:true, browserUrl:'http://localhost:18789/', tokenIncluded:true}), 18789));
});
