import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { hashSdkArtifact } from '../../plugin-sdk/src/candidate.ts';
import { createV2Package } from '../../plugin-sdk/src/cli/create.ts';
import { readFileZipEntries } from '../../plugin-sdk/src/cli/archive.ts';

const run = promisify(execFile);
const sha = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function pack(dir, env) {
    const cwd = resolve(import.meta.dirname, '..');
    await run('bun', ['run', 'marketplace:submit:build'], { cwd: resolve(cwd, '../..'), env });
    const { stdout } = await run('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir],
        { cwd, env });
    // No registry or pre-populated npm cache required for this non-Vue project.
    await run('tar', ['-xzf', JSON.parse(stdout)[0].filename], { cwd: dir, env });
    return join(dir, 'package/bin/or3-marketplace.cjs');
}

async function project(dir, cwd, env) {
    // Build the starter's runtime dependency from the packed CLI's SDK sources
    // outside the checkout. Neither build can resolve a sibling workspace.
    const sdk = join(dir, 'package/dist/sdk');
    await run('bun', ['build', 'src/index.ts', '--root', 'src', '--outdir', 'dist',
        '--format', 'esm', '--target', 'node', '--packages', 'external'], { cwd: sdk, env });
    const { stdout } = await run('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir],
        { cwd: sdk, env });
    createV2Package({ pluginId: 'author.example', directory: cwd, template: 'portable-v1',
        sdkSource: join(dir, JSON.parse(stdout)[0].filename) });
    const write = (path, value) => writeFile(join(cwd, path), value);
    const edit = async (path, fn) => write(path, fn(await readFile(join(cwd, path), 'utf8')));
    await edit('.authoring/profile.config.mjs', text => text.replace("version: '0.1.0',", "version: '0.1.0',\n    license: 'MIT',"));
    await edit('or3.manifest.json', text => text.replace('"version": "0.1.0",', '"version": "0.1.0",\n  "license": "MIT",'));
    const manifest = await json(join(cwd, 'or3.manifest.json'));
    await write('LICENSE', 'Fixture terms.');
    await write('THIRD_PARTY_NOTICES', 'Fixture notices.');
    await edit('client.mjs', text => text + '\nexport const sourceMarker = true;\n');
    // Keep the SDK's unused Vue peer offline even during frozen qualification.
    await mkdir(join(cwd, '.vendor/vue'));
    await write('.vendor/vue/package.json', JSON.stringify({ name: 'vue', version: '3.5.46' }));
    const pkg = await json(join(cwd, 'package.json'));
    pkg.overrides = { vue: 'file:./.vendor/vue' };
    pkg.devDependencies.vue = pkg.overrides.vue;
    await write('package.json', JSON.stringify(pkg));
    await write('.gitignore', 'node_modules/\nlocal-note.txt\n');
    await write('local-note.txt', 'private-note-marker');
    await run('bun', ['install', '--ignore-scripts', '--no-progress'], { cwd, env });
    const git = (...args) => run('git', args, { cwd, env });
    await git('init', '-q');
    const commit = async message => {
        await git('add', '.');
        await git('-c', 'user.name=Fixture', '-c', 'user.email=author@example.invalid',
            '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
        assert.equal((await git('status', '--porcelain')).stdout, '');
        return (await git('rev-parse', 'HEAD')).stdout.trim();
    };
    const revision = await commit('fixture');
    const tracked = (await git('ls-files')).stdout.trim().split('\n');
    return { manifest, revision, tracked, commit };
}

async function marketplace(t, manifest) {
    const draft = {
        id: 'sub_example', pluginId: manifest.id, version: manifest.version, status: 'draft',
        listingRevision: 0, revision: 1, uploads: {}, checklist: [],
        listing: { category: 'utilities', privacyUrl: 'https://example.org/privacy', supportUrl: 'https://example.org/help' },
    };
    const calls = [], uploads = {}, patches = [];
    let grant, receipt, failure, attempts = 0;
    const server = createServer(async (request, response) => {
        const send = (value, status = 200) => response.writeHead(status, { 'content-type': 'application/json' })
            .end(JSON.stringify(value));
        try {
            const url = new URL(request.url, origin);
            const route = request.method + ' ' + url.pathname.replace(/^\/api\/v1\/(developer\/)?/, '');
            calls.push(route);
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            if (route === 'POST oauth/authorize') {
                grant = JSON.parse(bytes);
                assert.equal(grant.code_challenge_method, 'S256');
                assert.match(grant.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
                const params = new URLSearchParams({ state: grant.state, code: 'or3_ac_fixture' });
                const callback = await fetch(grant.redirect_uri + '?' + params, { redirect: 'error' });
                assert.equal(callback.status, 200);
                return send({ id: 'coa_fixture' });
            }
            if (route === 'POST oauth/token') {
                const token = new URLSearchParams(bytes.toString());
                assert.equal(token.get('code'), 'or3_ac_fixture');
                assert.equal(token.get('redirect_uri'), grant.redirect_uri);
                assert.equal(createHash('sha256').update(token.get('code_verifier')).digest('base64url'), grant.code_challenge);
                return send({ token_type: 'Bearer', access_token: 'or3_at_fixture', refresh_token: 'or3_rt_fixture', expires_in: 900 });
            }
            assert.equal(request.headers.authorization, 'Bearer or3_at_fixture');
            assert.equal(request.headers.origin, origin);
            if (route === 'GET session') return send({
                account: 'usr_example', session: 'session_example',
                profile: { status: 'active', namespace: 'author', displayName: 'Author', submissionEnabled: true },
            });
            if (route === 'GET readiness' || route === 'GET project-status') {
                assert.equal(url.searchParams.get('pluginId'), manifest.id);
                if (route === 'GET project-status') return send({ submission: { id: draft.id } });
                assert.equal(url.searchParams.get('version'), manifest.version);
                return send({ ownedId: true, versionPublished: false });
            }
            if (route === 'POST uploads') {
                const { kind, bytes: size } = JSON.parse(bytes);
                assert(['source', 'package'].includes(kind));
                assert(!uploads[kind], 'retry must not reserve new uploads');
                uploads[kind] = { size };
                return send({ id: 'upl_' + kind });
            }
            const upload = route.match(/^(PUT|POST) uploads\/upl_(package|source)(\/finalize)?$/);
            if (upload) {
                const kind = upload[2], part = uploads[kind];
                if (request.method === 'PUT') {
                    assert(!part.bytes, 'retry must not resend archive bytes');
                    assert.equal(bytes.length, part.size);
                    part.bytes = bytes;
                    return send({});
                }
                assert.equal(upload[3], '/finalize');
                draft.uploads[kind] = { reservationId: 'upl_' + kind, contentBytes: part.size, contentSha256: sha(part.bytes) };
                return send(draft.uploads[kind]);
            }
            if (route === 'POST submissions') {
                assert.deepEqual(JSON.parse(bytes), { packageReservationId: 'upl_package', sourceReservationId: 'upl_source' });
                // Exhaust the in-process retry. A new process must pick up the two finalized IDs.
                if (++attempts <= 2) return send({ statusMessage: 'temporarily-unavailable' }, 503);
                return send({ id: draft.id });
            }
            if (route === 'GET submissions/' + draft.id) return send(draft);
            if (route === 'POST submissions/' + draft.id + '/receipt') {
                const body = JSON.parse(bytes);
                assert.equal(body.expectedListingRevision, draft.listingRevision++);
                receipt = body.receipt;
                draft.candidateReceipt = { status: 'matching' };
                return send({});
            }
            if (route === 'PATCH submissions/' + draft.id) {
                const patch = JSON.parse(bytes);
                assert.equal(patch.expectedListingRevision, draft.listingRevision++);
                patches.push(patch);
                Object.assign(draft.listing, patch.listing);
                return send({});
            }
            assert.fail('Unexpected request: ' + route);
        } catch (error) {
            failure ??= error;
            send({}, 400);
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections?.(); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    return { origin, calls, draft, patches, uploads, get receipt() { return receipt; }, check() { if (failure) throw failure; } };
}

test('packed CLI resumes a private draft and reproducibly prepares the next starter version', { timeout: 30_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'or3-journey-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cwd = join(dir, 'project');
    const env = {
        PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'),
        CODEX_HOME: join(dir, 'codex'), BUN_INSTALL_CACHE_DIR: join(dir, 'bun-cache'), npm_config_cache: join(dir, 'npm-cache'),
        OR3_MARKETPLACE_CREDENTIAL_STORE: 'file', CI: 'true', BUN_CONFIG_REGISTRY: 'http://127.0.0.1:1/',
    };
    const bin = await pack(dir, env);
    const help = JSON.parse((await run('node', [bin, '--help', '--json'], { cwd: dir, env })).stdout);
    assert.equal(help.defaultOrigin, 'https://marketplace.or3.chat');
    assert(help.help.includes(help.defaultOrigin));
    const { manifest, revision, tracked, commit } = await project(dir, cwd, env);
    const api = await marketplace(t, manifest);
    const cli = async (args, expected = 0) => {
        const result = await run('node', [bin, ...args, '--json', '--no-browser', '--origin', api.origin],
            { cwd, env, timeout: 10_000 }).catch(error => error);
        api.check();
        const { stdout, stderr } = result;
        assert.doesNotMatch(stdout + stderr, /or3_(?:at|rt|ac)_fixture|private-note-marker|sourceMarker/);
        assert.equal(result.code ?? 0, expected, stdout + stderr);
        assert.equal(stdout.trim().split('\n').length, 1);
        return JSON.parse(stdout);
    };
    const candidate = join(dir, 'candidate');
    // Local-only dependency overrides are valid for a terminal build, but
    // would fail the server's final GitHub check. Catch them before a build.
    const github = await cli(['check', '.', '--github', '--prepare', '--out', candidate], 2);
    assert.equal(github.status, 'blocked');
    assert(github.issues.some(issue => issue.code === 'github-workspace'));
    assert(github.issues.some(issue => issue.code === 'github-dependency'));
    assert.equal(github.exact, false);
    const preview = await cli(['check', '.', '--prepare', '--out', candidate]);
    assert.equal(preview.exact, true);
    assert.equal(preview.source.revision, revision);
    assert.deepEqual(api.calls, []);
    assert.equal((await cli(['login'])).status, 'signed-in');
    const apply = ['apply', '.', '--candidate', candidate];
    const consent = await cli(apply, 2);
    assert.equal(consent.status, 'confirmation-required');
    assert.equal(consent.origin, api.origin);
    assert.equal(consent.namespace, 'author');
    assert.deepEqual(api.calls.filter(route => !route.startsWith('GET ')), ['POST oauth/authorize', 'POST oauth/token']);
    assert.equal((await cli([...apply, '--yes'], 1)).code, 'confirmation-required');
    const approved = [...apply, '--yes', '--expect-package', preview.archiveSha256, '--expect-source', preview.sourceArchiveSha256];
    assert.equal((await cli([...approved.slice(0, -1), preview.archiveSha256], 1)).code, 'archives-changed');
    assert.equal(api.calls.filter(route => route.startsWith('POST uploads')).length, 0);
    assert.equal((await cli(approved, 1)).code, 'temporarily-unavailable');
    const saved = await cli(approved);
    assert.equal(saved.nextAction, 'confirm-in-browser');
    assert.equal(api.calls.filter(route => route === 'POST submissions').length, 3);
    assert.equal(api.receipt.source.revision, revision);
    assert.equal(saved.url, api.origin + '/developer/submissions/' + api.draft.id);
    assert.deepEqual(api.receipt, await json(join(candidate, 'receipt.json')));
    for (const kind of ['package', 'source']) {
        const { bytes } = api.uploads[kind];
        const digest = kind === 'package' ? 'archiveSha256' : 'sourceArchiveSha256';
        for (const report of [preview, consent, saved, api.receipt]) assert.equal(report[digest], sha(bytes));
        const entries = await readFileZipEntries(bytes);
        const inventory = entries.map(({ path, bytes }) => ({ path, bytes: bytes.length }));
        assert.deepEqual(preview[kind + 'Files'], inventory);
        assert.deepEqual(consent[kind + 'Files'], inventory);
        assert(!entries.some(entry => entry.path === 'local-note.txt'));
        const uploaded = JSON.parse(Buffer.from(entries.find(entry => entry.path === 'or3.manifest.json').bytes));
        assert.equal(uploaded.id, manifest.id);
        assert.equal(uploaded.version, manifest.version);
        if (kind === 'source') {
            assert.deepEqual(uploaded, manifest);
            assert.deepEqual(entries.map(entry => entry.path).sort(), tracked.sort());
        }
    }

    // Model an intervening edit in another browser tab, then explicitly accept the current revision.
    api.draft.listing.supportUrl = 'https://example.org/browser';
    api.draft.listingRevision++;
    const listing = join(dir, 'listing.json');
    const change = { supportUrl: 'https://example.org/new' };
    await writeFile(listing, JSON.stringify(change));
    const resume = ['apply', '--resume', saved.id, '--listing', listing];
    assert.equal((await cli(resume, 1)).code, 'revision-required');
    assert.equal((await cli([...resume, '--revision', String(saved.listingRevision)], 1)).code, 'draft-changed');
    assert.deepEqual(api.patches, []);
    assert.equal(api.draft.listing.supportUrl, 'https://example.org/browser');
    const status = await cli(['status']);
    assert.equal(status.id, saved.id);
    const updated = await cli([...resume, '--revision', String(status.listingRevision)]);
    assert.deepEqual(api.patches, [{ expectedListingRevision: status.listingRevision, listing: change }]);
    assert.equal(updated.nextAction, 'confirm-in-browser');
    assert.equal(api.draft.status, 'draft');
    api.draft.status = 'in_review';
    assert.equal((await cli(['status', saved.id])).nextAction, 'await-review');
    const installed = await cli(['skill', 'install', '--agent', 'codex']);
    assert.equal(installed.status, 'installed');
    assert.equal(installed.path, join(env.CODEX_HOME, 'skills/or3-marketplace-submit'));
    assert.deepEqual(await readFile(join(installed.path, 'SKILL.md')),
        await readFile(join(dir, 'package/skills/or3-marketplace-submit/SKILL.md')));

    // A new commit changes the two archives. Rerunning the same commit must
    // reproduce all three files, even with a different output directory.
    const calls = api.calls.length;
    const version = '0.1.1';
    const bump = await cli(['version', version, '--write']);
    assert.equal(bump.from, manifest.version);
    assert.equal(bump.status, 'updated');
    const nextRevision = await commit('prepare update');
    assert.notEqual(nextRevision, revision);
    const next = join(dir, 'next'), repeat = join(dir, 'repeat');
    const update = await cli(['check', '.', '--prepare', '--out', next]);
    assert.equal(update.version, version);
    assert.deepEqual(update.source, { revision: nextRevision, dirty: false });
    assert.notEqual(update.archiveSha256, preview.archiveSha256);
    assert.notEqual(update.sourceArchiveSha256, preview.sourceArchiveSha256);
    const receipt = await json(join(next, 'receipt.json'));
    assert.equal(receipt.version, version);
    assert.equal(receipt.build.sdkArtifactSha256, hashSdkArtifact(join(cwd, 'node_modules/@or3/plugin-sdk')).sdkArtifactSha256);
    for (const name of ['package.zip', 'source.zip']) {
        const files = await readFileZipEntries(await readFile(join(next, name)));
        const entry = files.find(file => file.path === 'or3.manifest.json');
        assert.equal(JSON.parse(Buffer.from(entry.bytes)).version, version);
    }
    await cli(['check', '.', '--prepare', '--out', repeat]);
    for (const name of ['package.zip', 'source.zip', 'receipt.json']) {
        assert.deepEqual(await readFile(join(repeat, name)), await readFile(join(next, name)), name);
    }
    assert.equal(api.calls.length, calls);
});
