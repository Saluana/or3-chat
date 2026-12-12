import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manageSkill } from '../src/skill.mjs';

const name = 'or3-marketplace-submit';
const conflict = { code: 'skill-conflict' };
async function fixture(t, agent = 'codex') {
    const root = await mkdtemp(join(tmpdir(), 'or3-skill-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const baseDirectory = join(root, 'skills');
    const path = join(baseDirectory, name);
    const entry = join(path, 'SKILL.md');
    const run = (action, version = '1.0.0') => manageSkill({ action, agent, version, baseDirectory });
    return { root, baseDirectory, path, entry, run };
}

for (const agent of ['codex', 'claude']) {
    test(`${agent} installs only the shipped skill, upgrades and uninstalls cleanly`, async (t) => {
        const { root, baseDirectory, path, entry, run } = await fixture(t, agent);
        assert.equal((await run('status')).status, 'not-installed');
        assert.deepEqual(await readdir(root), []);
        const installed = await run('install');
        assert.deepEqual(installed, { agent, status: 'installed', path, version: '1.0.0' });
        assert.deepEqual(await run('install'), installed);
        assert.deepEqual(await readFile(entry), await readFile(join(import.meta.dirname, '..', 'skills', name, 'SKILL.md')));
        assert.equal((await run('install', '1.1.0')).version, '1.1.0');
        assert.equal((await run('status')).version, '1.1.0');
        await mkdir(join(baseDirectory, 'another-skill'));
        assert.deepEqual(await run('uninstall'), { agent, status: 'uninstalled', path, version: '1.1.0' });
        assert.equal((await run('uninstall')).status, 'not-installed');
        assert.deepEqual(await readdir(baseDirectory), ['another-skill']);
    });
}

test('an existing hand-written skill survives install and uninstall', async (t) => {
    const { path, entry, run } = await fixture(t);
    await mkdir(path, { recursive: true });
    await writeFile(entry, 'my previous skill');
    assert.equal((await run('status')).status, 'unmanaged');
    await assert.rejects(run('install'), conflict);
    await assert.rejects(run('uninstall'), conflict);
    assert.equal(await readFile(entry, 'utf8'), 'my previous skill');
});

for (const edit of ['SKILL.md', '.or3-marketplace.json', 'notes']) {
    test(`preserves user changes to ${edit}`, async (t) => {
        const { path, run } = await fixture(t);
        await run('install');
        await writeFile(join(path, edit), 'local change');
        assert.equal((await run('status')).status, 'modified');
        await assert.rejects(run('install', '2.0.0'), conflict);
        await assert.rejects(run('uninstall'), conflict);
        assert.equal(await readFile(join(path, edit), 'utf8'), 'local change');
    });
}

for (const linked of ['base', 'directory', 'entry', 'marker']) {
    test(`refuses symbolic link in ${linked}`, async (t) => {
        const { root, baseDirectory, path, entry, run } = await fixture(t);
        const other = join(root, 'other');
        if (linked === 'base' || linked === 'directory') {
            await mkdir(other);
            if (linked === 'directory') await mkdir(baseDirectory);
            await symlink(other, linked === 'base' ? baseDirectory : path, 'dir');
        } else {
            await run('install');
            const replaced = linked === 'entry' ? entry : join(path, '.or3-marketplace.json');
            await writeFile(other, await readFile(replaced));
            await unlink(replaced);
            await symlink(other, replaced);
        }
        await assert.rejects(run('install', '2.0.0'), conflict);
        await assert.rejects(run('uninstall'), conflict);
    });
}

test('agent names and actions cannot control paths', async (t) => {
    const { run } = await fixture(t, '../other');
    await assert.rejects(run('install'), { code: 'skill-invalid' });
    const valid = await fixture(t);
    await assert.rejects(valid.run('delete'), { code: 'skill-invalid' });
});

test('refuses to discard supplemental metadata from another installer', async (t) => {
    const { run, path } = await fixture(t);
    await run('install');
    const marker = join(path, '.or3-marketplace.json');
    const metadata = JSON.parse(await readFile(marker, 'utf8'));
    await writeFile(marker, JSON.stringify({ ...metadata, backup: 'local' }) + '\n');
    await assert.rejects(run('uninstall'), conflict);
    await assert.rejects(run('install', '1.1.0'), conflict);
    assert.equal(JSON.parse(await readFile(marker, 'utf8')).backup, 'local');
});
