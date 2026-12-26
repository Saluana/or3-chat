import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli/deploy-ui.mjs', import.meta.url));

test('UI preview checks committed changes in an isolated repository', t => {
    const cwd = mkdtempSync(join(tmpdir(), 'or3-ui-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const commit = () => {
        git('add', '-A');
        git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org',
            'commit', '--no-gpg-sign', '-qm', 'fixture');
        return git('rev-parse', 'HEAD');
    };
    const check = (code, message, ...args) => {
        const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
        const output = result.stdout + result.stderr;
        assert.equal(result.status, code, output);
        assert.match(output, message);
    };
    git('init', '-q', '-b', 'production');
    mkdirSync(join(cwd, 'app/components'), { recursive: true });
    writeFileSync(join(cwd, 'server.ts'), 'original');
    const base = commit();
    const preview = ['--dry-run', '--base', base];
    check(1, /Use bun run deploy:ui/);
    check(0, /No changes/, ...preview);
    writeFileSync(join(cwd, 'app/components/Chat.vue'), 'chat');
    check(1, /must be clean/, ...preview);
    const ui = commit();
    check(1, /Vue requires review/, ...preview);
    check(1, /Vue requires review/, ...preview, '--reviewed-vue', base);
    check(0, /Path check passed/, ...preview, '--reviewed-vue', ui);
    mkdirSync(join(cwd, 'app/assets'));
    writeFileSync(join(cwd, 'app/assets/theme.css'), 'body{}');
    const css = commit();
    check(0, /Path check passed/, '--dry-run', '--base', ui);
    git('rm', '-q', 'app/components/Chat.vue');
    const removed = commit();
    check(1, /Vue requires review/, '--dry-run', '--base', css);
    check(0, /Path check passed/, '--dry-run', '--base', css, '--reviewed-vue', removed);
    git('switch', '-qc', 'other');
    check(1, /production branch/, ...preview);
    git('switch', '-q', 'production');
    mkdirSync(join(cwd, 'app/components'), { recursive: true });
    git('mv', 'server.ts', 'app/components/New.vue');
    const moved = commit();
    check(1, /BLOCK D "server.ts"/, '--dry-run', '--base', ui);
    check(1, /BLOCK D "server.ts"/, '--dry-run', '--base', ui, '--reviewed-vue', moved);
    symlinkSync('Chat.vue', join(cwd, 'app/components/Link.vue'));
    commit();
    check(1, /BLOCK A .*Link.vue/, '--dry-run', '--base', moved);
});
