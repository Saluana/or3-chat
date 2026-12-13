import assert from 'node:assert/strict';
import { chmodSync, cpSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createV2Package } from '../../plugin-sdk/src/cli/create.ts';
import { changeVersion } from '../src/version.mjs';

const config = '.authoring/profile.config.mjs';
const template = resolve(import.meta.dirname, '../../plugin-sdk/templates/portable-v1');
const next = '1.2.0-rc.2+build.5';
function fixture(t, scaffold = false) {
    const dir = mkdtempSync(join(tmpdir(), 'or3-version-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, 'plugin');
    if (scaffold) createV2Package({ directory: root, pluginId: 'acme.greeting' });
    else cpSync(template, root, { recursive: true });
    const path = name => join(root, name);
    const read = name => readFileSync(path(name), 'utf8');
    const edit = (name, change) => writeFileSync(path(name), change(read(name)));
    const snapshot = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(file => file.isFile()).map(file => {
            const name = join(file.parentPath, file.name).slice(root.length + 1);
            return [name, read(name)];
        }));
    const run = (options = {}) => changeVersion({ root, version: next, ...options });
    return { root, dir, path, read, edit, run, snapshot };
}

for (const scaffold of [false, true]) {
    test('previews then updates only plugin version literals on the ' + (scaffold ? 'generated starter' : 'SDK template'), async (t) => {
        const { run, snapshot, read } = fixture(t, scaffold);
        const before = snapshot();
        const preview = await run();
        assert.equal(preview.status, 'preview');
        assert.equal(preview.from, '0.1.0');
        assert.equal(preview.version, next);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(preview.files, [config, 'or3.manifest.json', 'client.mjs', 'package.json']);
        assert.equal((await run({ write: true })).status, 'updated');
        const expected = { ...before };
        for (const name of preview.files) expected[name] = before[name].replace('0.1.0', next);
        assert.deepEqual(snapshot(), expected);
        assert.equal(JSON.parse(read('or3.manifest.json')).stateCompatibility.version, 1);
        assert.equal((await run({ version: '2.0.0' })).from, next);
        await assert.rejects(run({ write: true }), { code: 'version-unchanged' });
    });
}

test('keeps chosen license, unrelated edits and formatting untouched', async (t) => {
    const { edit, read, run } = fixture(t);
    edit(config, text => text.replace("version: '0.1.0',", "version: '0.1.0',\n    license: 'MIT',"));
    edit('or3.manifest.json', text => text.replace('"version": "0.1.0",', '"version": "0.1.0",\n  "license": "MIT",'));
    edit('package.json', text => JSON.stringify({ meta: { version: '0.1.0' }, ...JSON.parse(text) }));
    edit('client.mjs', text => "// version: '0.1.0'\n" + text);
    const original = read('package.json');
    await run({ write: true });
    assert.equal(JSON.parse(read('or3.manifest.json')).license, 'MIT');
    assert.equal(read('package.json'), original.replace(',"version":"0.1.0"', ',"version":"' + next + '"'));
    assert.ok(read('client.mjs').startsWith("// version: '0.1.0'\n"));
});

test('refuses ambiguous or executable authoring inputs without running them or touching files', async (t) => {
    const { run, edit, snapshot } = fixture(t);
    edit(config, text => 'globalThis.__or3VersionHelperImported = true;\n' + text);
    const before = snapshot();
    await assert.rejects(run({ write: true }), { code: 'version-unsupported' });
    assert.equal(globalThis.__or3VersionHelperImported, undefined);
    assert.deepEqual(snapshot(), before);
});

for (const [name, oldText, newText, code] of [
    [config, "version: '0.1.0',", "version: '0.1.0', version: '0.1.0',", 'version-unsupported'],
    [config, "version: '0.1.0',", "version: process.env.VERSION,", 'version-unsupported'],
    [config, "version: '0.1.0',", "...getManifest(), version: '0.1.0',", 'version-unsupported'],
    ['.authoring/generate.mjs', 'const check =', 'console.warn("custom"); const check =', 'version-unsupported'],
    ['client.mjs', '0.1.0', '0.2.0', 'version-drift'],
    ['or3.manifest.json', '0.1.0', '0.2.0', 'version-drift'],
    ['or3.setup.json', 'Greeting', 'Changed', 'version-drift'],
    ['or3.package-policy.json', 'settings.write', 'settings.read', 'version-drift'],
    ['package.json', '0.1.0', '0.2.0', 'version-drift'],
    ['package.json', '"version":', '"version":"0.2.0","version":', 'version-unsupported'],
]) {
    test('leaves the whole tree untouched for ' + name + ' containing ' + newText, async (t) => {
        const { run, edit, snapshot } = fixture(t);
        edit(name, text => text.replace(oldText, newText));
        const before = snapshot();
        await assert.rejects(run({ write: true }), { code });
        assert.deepEqual(snapshot(), before);
    });
}

test('requires strict semver and explicit boolean write permission', async (t) => {
    const { run, snapshot } = fixture(t);
    const before = snapshot();
    for (const version of ['v2.3.0', '01.0.0', 'latest', '1.0.0;echo', {}, undefined]) {
        await assert.rejects(run({ version, write: true }), { code: 'version-invalid' });
    }
    await assert.rejects(run({ write: 'true' }), { code: 'version-unsupported' });
    assert.deepEqual(snapshot(), before);
});

test('refuses symlinked roots and authoring directories', async (t) => {
    const { dir, root, path, run, read } = fixture(t);
    const linked = join(dir, 'link');
    symlinkSync(root, linked, 'dir');
    await assert.rejects(run({ root: linked, write: true }), { code: 'version-directory' });
    const before = read(config);
    renameSync(path('.authoring'), path('other'));
    symlinkSync(path('other'), path('.authoring'), 'dir');
    await assert.rejects(run({ write: true }), { code: 'version-directory' });
    assert.equal(read(config), before);
});

for (const link of [symlinkSync, linkSync]) {
    test('refuses ' + link.name + ' files before replacing any version', async (t) => {
        const { path, snapshot, run } = fixture(t);
        renameSync(path('package.json'), path('other'));
        link(path('other'), path('package.json'));
        const before = snapshot();
        await assert.rejects(run({ write: true }), { code: 'version-file' });
        assert.deepEqual(snapshot(), before);
    });
}

test('a failed staging write leaves all originals and no backup files behind', {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
    const { root, run, snapshot } = fixture(t);
    const before = snapshot();
    // The first change stages in .authoring. A later file cannot stage in root.
    chmodSync(root, 0o500);
    try {
        await assert.rejects(run({ write: true }), { code: 'version-write' });
    } finally {
        chmodSync(root, 0o700);
    }
    assert.deepEqual(snapshot(), before);
});
