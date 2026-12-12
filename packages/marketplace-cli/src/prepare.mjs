import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sdkManifestSource from '../../plugin-sdk/package.json' with { type: 'text' };
import { SUBPATH_ENTRIES } from '../../plugin-sdk/scripts/publish-entries.mjs';
import { createV2Candidate, hashSdkArtifact, qualifyCandidateDirectory } from '../../plugin-sdk/src/candidate.ts';
import { deriveCandidateAuthoritySha256 } from '../../plugin-sdk/src/authority.ts';
import { verifyCanonicalPackageEntries } from '../../plugin-sdk/src/package-tree.ts';
import { readFileZipEntries } from '../../plugin-sdk/src/cli/archive.ts';
import { checkMarketplace } from '../../plugin-sdk/src/cli/marketplace-check.ts';
import { isSensitiveSourceName } from '../../plugin-sdk/src/cli/source-inputs.ts';
import { checkGitHubPackage, githubMetadataBytes, parseManifestV2, safeGitHubPath, scanCredentialText,
    selectFiles, selectionProblems } from './contracts.mjs';

const PORTABLE = 'or3-portable-client-v1';
const TRUSTED = 'or3-trusted-host-v2';
const MANIFEST = 'or3.manifest.json';
const ARCHIVE_LIMIT = 32 * 1024 * 1024;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Offline and read-only. The exact post-build inventory is returned by prepareCandidate. */
export async function inspectProject(root = '.', { github = false } = {}) {
    const report = await checkMarketplace(root);
    const issue = (code, file, message) => {
        if (!report.issues.some(item => item.code === code && item.file === file)) {
            report.issues.push({ code, file, message });
        }
    };
    let requestedGrants = [];
    try {
        const manifest = JSON.parse(await readFile(join(root, MANIFEST), 'utf8'));
        const result = parseManifestV2(manifest);
        if (!result.ok) {
            for (const problem of result.issues) issue(problem.code, MANIFEST, problem.message);
        } else {
            const facts = result.value;
            requestedGrants = facts.requestedGrants;
            if (facts.runtimeKind === 'server-only' && facts.trust === 'trusted-host') {
                issue('server-only-unsupported', MANIFEST,
                    'Marketplace trusted-host review requires a host client entry. Server-only packages are not supported.');
            } else if (!facts.profile || facts.profile !== report.profile) {
                issue('profile-unsupported', MANIFEST, 'Check the declared runtime, trust mode and required profile.');
            }
        }
    } catch {
        issue('manifest-unreadable', MANIFEST, 'Choose a project with a readable or3.manifest.json at its root.');
    }
    if (report.profile === PORTABLE && !report.sourceFiles.some(({ path }) => ['bun.lock', 'bun.lockb'].includes(path))) {
        issue('lockfile-missing', 'bun.lock', 'Run bun install and commit the Bun lockfile for a reproducible build.');
    }
    if (github) await inspectGitHubInputs(root, report, issue);
    return { ...report, requestedGrants, status: report.issues.length ? 'blocked' : 'ready' };
}

// A clean worktree can still differ from the Git blobs that Marketplace
// checks, for example after checkout filters or automatic CRLF conversion.
async function inspectGitHubInputs(root, report, issue) {
    if (report.profile !== PORTABLE) {
        issue('github-profile', MANIFEST, 'GitHub imports support portable clients. Use the CLI to upload a trusted package.');
        return;
    }
    const files = new Map(report.sourceFiles.map(entry => [entry.path, entry]));
    let pkg;
    if (files.has('package.json')) {
        try {
            const data = await readInput(join(root, 'package.json'), 'package.json', githubMetadataBytes);
            pkg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
        } catch { /* The shared validator returns the safe package diagnostic. */ }
    }
    for (const item of checkGitHubPackage(pkg, files).issues) issue(item.code, item.file, item.message);
    if (files.get(MANIFEST)?.bytes > githubMetadataBytes) {
        issue('github-manifest-size', MANIFEST, 'Reduce or3.manifest.json to at most 128 KiB for GitHub import.');
    }
    for (const path of files.keys()) {
        if (!safeGitHubPath(path)) issue('github-path', path, 'Use a normalized, portable GitHub file path up to 512 characters.');
        if (path.endsWith('/' + MANIFEST)) issue('github-nested-plugin', path, 'Move nested plugins into separate package directories.');
    }
    if (report.issues.length) return;
    try {
        const tree = execFileSync('git', ['ls-tree', '-r', '-z', report.source.revision, '--', '.'],
            { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
        const blobs = new Map();
        for (const row of tree.split('\0')) {
            const entry = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
            if (entry) blobs.set(entry[2], entry[1]);
        }
        for (const path of files.keys()) {
            const bytes = await readInput(join(root, path), path, ARCHIVE_LIMIT, { allowEmpty: true });
            const digest = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
            if (blobs.get(path) !== digest) {
                issue('github-blob-mismatch', path,
                    'Checkout bytes differ from Git. Check .gitattributes for CRLF conversion, filters or Git LFS. Commit the intended bytes and retry from a clean checkout.');
            }
        }
    } catch {
        issue('github-tree-unreadable', '.', 'Could not compare source files with Git. Check the checkout and file permissions.');
    }
}

// Read a bounded regular file exactly once. Retain these bytes through preview,
// qualification and upload, even if the supplied paths change beneath us.
async function readInput(path, name, limit = ARCHIVE_LIMIT, { allowEmpty = false } = {}) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await handle.stat();
        const size = info.size;
        if (!info.isFile() || (!size && !allowEmpty) || size > limit) {
            const ceiling = limit === ARCHIVE_LIMIT ? '32 MiB' : '64 KiB';
            fail('rebuild-required', name + ' must be a nonempty regular file up to ' + ceiling + '.');
        }
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
            const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
            if (!bytesRead) fail('rebuild-required', name + ' changed while reading. Try again.');
            offset += bytesRead;
        }
        if ((await handle.stat()).size !== size) fail('rebuild-required', name + ' changed while reading. Try again.');
        return bytes;
    } finally {
        await handle.close();
    }
}

async function writeCandidate(directory, packageBytes, sourceBytes, receiptBytes) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory() || (await readdir(directory)).length) {
        fail('candidate-exists', 'Choose a new empty output directory. Use --candidate to reuse a tested build.');
    }
    for (const [name, data] of [['package.zip', packageBytes], ['source.zip', sourceBytes], ['receipt.json', receiptBytes]]) {
        await writeFile(join(directory, name), data, { flag: 'wx', mode: 0o600 });
    }
}

async function inspectBytes(report, packageBytes, sourceBytes, receiptBytes) {
    let files = await selectFiles({}, [new File([packageBytes], 'package.zip')], 'package');
    files = await selectFiles(files, [new File([sourceBytes], 'source.zip')], 'source');
    if (receiptBytes) files = await selectFiles(files, [new File([receiptBytes], 'receipt.json')], 'receipt');
    const problems = selectionProblems(files);
    if (problems.length) fail('rebuild-required', problems.join(' '));
    // Legacy SDKs sometimes recorded absolute checkout and output paths.
    // Altering the command in place would invalidate the tested provenance.
    const command = files.receipt?.value.build.command;
    if (command && (scanCredentialText(command).length || scanCredentialText(JSON.stringify(files.receipt.value)).length)) {
        fail('rebuild-required', 'The receipt appears to contain credentials. Rotate the exposed credentials and rebuild.');
    }
    if (command && /(?:^|[\s"'=])(?:\/|[a-z]:[\\/]|\\\\|file:\/{1,2})/i.test(command)) {
        fail('rebuild-required',
            'This receipt contains a private absolute path. Rebuild with relative paths or let apply create a new candidate.');
    }
    const facts = files.package.manifest;
    if (!facts || facts.id !== report.pluginId || facts.version !== report.version || facts.profile !== report.profile ||
        facts.trust !== (report.profile === PORTABLE ? 'isolated-client' : 'trusted-host') ||
        JSON.stringify([...facts.requestedGrants].sort()) !== JSON.stringify([...report.requestedGrants].sort())) {
        fail('rebuild-required', 'The package identity, runtime or requested grants differ from this checkout. Rebuild it.');
    }
    const inventory = archive => archive.entries.map(({ name, uncompressedSize }) => ({ path: name, bytes: uncompressedSize }));
    const sourceFiles = inventory(files.source);
    const warnings = [...(report.warnings ?? [])];
    if (!receiptBytes) {
        warnings.push({ code: 'source-unverified', file: 'source archive',
            message: 'This supplied archive has no verified Git revision. Check its contents against your source before publishing.' });
        for (const { path } of sourceFiles) {
            if (isSensitiveSourceName(path) && !warnings.some(item => item.file === path && item.code === 'source-sensitive-name')) {
                warnings.push({ code: 'source-sensitive-name', file: path,
                    message: 'This source file will be public. Check it for embedded credentials before submission.' });
            }
        }
    }
    return {
        pluginId: facts.id, version: facts.version, profile: facts.profile, warnings,
        source: receiptBytes ? report.source : { provenance: 'unverified' },
        packageFiles: inventory(files.package), sourceFiles,
        packageBytes, sourceBytes, archiveSha256: files.package.digest, sourceArchiveSha256: files.source.digest,
    };
}

// SDK prepack rewrites only package.json. Support both identities without
// executing project code, changing a receipt, or accepting a different SDK.
// The normal qualifier rehashes the selected manifest and every SDK source.
async function matchingSdkRoot(sdkRoot, scratch, build) {
    const current = hashSdkArtifact(sdkRoot);
    if (build.sdkVersion !== current.sdkVersion) {
        fail('rebuild-required', 'The candidate uses another SDK version. Rebuild with this CLI or use its matching version.');
    }
    if (build.sdkArtifactSha256 === current.sdkArtifactSha256) return sdkRoot;
    const manifest = JSON.parse(sdkManifestSource);
    manifest.exports = Object.fromEntries(Object.entries(SUBPATH_ENTRIES).map(([key, path]) =>
        [key, { types: './dist/' + path + '.d.ts', import: './dist/' + path + '.js' }]));
    delete manifest.private;
    const packed = JSON.stringify(manifest, null, 2) + '\n';
    const installed = await readFile(join(sdkRoot, 'package.json'), 'utf8');
    if (installed !== packed && installed !== sdkManifestSource) {
        fail('rebuild-required', 'This SDK manifest has changed. Rebuild with an unmodified installation.');
    }
    const alias = join(scratch, 'sdk');
    await mkdir(alias, { mode: 0o700 });
    await writeFile(join(alias, 'package.json'), installed === packed ? sdkManifestSource : packed, { flag: 'wx', mode: 0o600 });
    await symlink(resolve(sdkRoot, 'src'), join(alias, 'src'), 'junction');
    return alias;
}

// The SDK verifies the archive, tree and build provenance. A reused receipt
// must also describe the actual descriptors inside that archive.
async function verifyDescriptors(pkg, receipt) {
    const entries = await readFileZipEntries(pkg);
    const descriptor = name => JSON.parse(new TextDecoder().decode(entries.find(entry => entry.path === name)?.bytes));
    const authority = deriveCandidateAuthoritySha256({
        manifest: descriptor(MANIFEST),
        policy: descriptor('or3.package-policy.json'),
        setup: descriptor('or3.setup.json'),
    });
    const tree = verifyCanonicalPackageEntries(entries.map(entry => ({ ...entry, kind: 'file', mode: 0o644 })));
    if (authority !== receipt.authoritySha256 || tree.manifestDigest !== receipt.manifestSha256) {
        fail('rebuild-required', 'The receipt does not match the packaged manifest or permissions. Rebuild the candidate.');
    }
}

// Bun's diagnostic text combines absolute paths, error messages and source
// excerpts on the same line. Return only a known location and a fixed hint.
function bundleDiagnostic(message, report) {
    if (!/^Bundl(?:ing|ed) /.test(message)) return;
    const text = message.slice(0, 4096);
    const position = /:([1-9]\d{0,7}):(\d{1,7})(?:\s|$)/.exec(text);
    const prefix = text.slice(0, position?.index ?? 0).replaceAll('\\', '/');
    const file = report.sourceFiles.find(({ path }) =>
        path.length <= 96 && /^[\w.-]+(?:\/[\w.-]+)*$/.test(path) &&
        !/(?:^|\/)\.{1,2}(?:\/|$)|(?:token|credential|secret|or3_[a-z]+_|[\w-]{24})/i.test(path) &&
        !scanCredentialText(path).length && (prefix.endsWith('/' + path) || prefix.endsWith('\n' + path)));
    const where = position ? ' at ' + (file ? file.path + ':' : 'line ') + position[1] + ':' + position[2] : '';
    let hint = 'Run or3-plugin build . locally to inspect the full compiler diagnostics.';
    if (/Bundled input .* is excluded/.test(text)) {
        hint = 'An import is excluded from the source archive. Check Git tracking, ignore rules and package boundaries.';
    } else if (/could not resolve|cannot find module|module not found|still imports/i.test(text)) {
        hint = 'Could not resolve an import. Check its path and run bun install --frozen-lockfile.';
    } else if (/no matching export|does not provide an export/i.test(text)) {
        hint = 'An import has no matching export. Check the exported name and installed dependency version.';
    } else if (/unexpected build outputs/i.test(text)) {
        hint = 'The build emitted extra files. Bundle the client into a single JavaScript entry.';
    } else if (/expected|syntax error|unterminated|invalid character/i.test(text)) {
        hint = 'Check the syntax around the reported position and rebuild.';
    }
    return 'Bundling failed' + where + '. ' + hint;
}

/** Build or reuse one frozen candidate. No project CLI, upload, login or review transition. */
export async function prepareCandidate({
    root = '.', report, sdkRoot = resolve(import.meta.dirname, '../../plugin-sdk'),
    candidateDirectory, trustedPackagePath, sourceArchivePath, outputDirectory,
}) {
    root = resolve(root);
    report ??= await inspectProject(root);
    if (report.status !== 'ready') fail('rebuild-required', 'Resolve the local check issues before preparing this release.');
    const trusted = report.profile === TRUSTED;
    if (trusted && (!trustedPackagePath || !sourceArchivePath || candidateDirectory || outputDirectory)) {
        fail('trusted-archives-required',
            'For trusted-host packages provide --trusted-package <package.zip> and --source-archive <source.zip or source.tar.gz>.');
    }
    if (!trusted && (report.profile !== PORTABLE || trustedPackagePath || sourceArchivePath || (candidateDirectory && outputDirectory))) {
        fail('invalid-candidate-options', 'Choose either a portable build or --candidate. Archive options are for trusted-host packages.');
    }

    let scratch;
    try {
        if (trusted) {
            const pkg = await readInput(trustedPackagePath, 'Built package');
            const src = await readInput(sourceArchivePath, 'Source archive');
            return await inspectBytes(report, pkg, src);
        }

        scratch = await mkdtemp(join(tmpdir(), 'or3-marketplace-'));
        if (!candidateDirectory) {
            await createV2Candidate(root, {
                outputDirectory: scratch, sdkRoot, command: 'or3-marketplace apply .',
            });
        }
        const directory = candidateDirectory || scratch;
        const pkg = await readInput(join(directory, 'package.zip'), 'package.zip');
        const src = await readInput(join(directory, 'source.zip'), 'source.zip');
        const raw = await readInput(join(directory, 'receipt.json'), 'receipt.json', 64 * 1024);
        const result = await inspectBytes(report, pkg, src, raw);
        // Qualify a private snapshot so a concurrent file replacement cannot
        // cause the verifier and the uploader to observe different inputs.
        if (candidateDirectory) await writeCandidate(scratch, pkg, src, raw);
        const sdk = candidateDirectory ? await matchingSdkRoot(sdkRoot, scratch, JSON.parse(raw).build) : sdkRoot;
        const { receipt } = await qualifyCandidateDirectory(root, scratch, { sdkRoot: sdk });
        if (receipt.archiveSha256 !== result.archiveSha256 || receipt.sourceArchiveSha256 !== result.sourceArchiveSha256 ||
            receipt.profile !== result.profile || receipt.source.revision !== report.source.revision) {
            fail('rebuild-required', 'The candidate no longer matches the checked project. Check the source and rebuild.');
        }
        if (candidateDirectory) await verifyDescriptors(pkg, receipt);
        if (outputDirectory) await writeCandidate(outputDirectory, pkg, src, raw);
        return { ...result, receipt, source: receipt.source };
    } catch (cause) {
        if (['candidate-exists', 'rebuild-required'].includes(cause.code)) throw cause;
        // JSON parsers may quote untrusted input in an exception message.
        if (cause instanceof SyntaxError) {
            fail('rebuild-required', 'Could not read the candidate JSON. Rebuild the package and receipt.');
        }
        if (cause.code === 'EEXIST') fail('candidate-exists', 'Choose a new empty output directory.');
        if (['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR'].includes(cause.code)) {
            fail('rebuild-required', 'Could not read the build inputs. Check the project and archive paths and use regular files.');
        }
        const reason = bundleDiagnostic(cause.message ?? '', report) ??
            cause.message?.split('\n')[0]?.replaceAll(root, '.')?.replaceAll(scratch ?? '\0', '<candidate>');
        fail('rebuild-required', reason || 'Candidate preparation failed. Rebuild from a clean checkout.');
    } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
    }
}
