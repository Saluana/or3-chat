import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { collectSourceSnapshot, probeGitSourceControl, type SourceOmissionReason } from '../candidate';
import { PORTABLE_PROFILE_ID } from '../profile';
import { isSpdxExpression } from './license';
import { listPackageFiles, posix, readJsonObject } from './shared';
import { containsCredentials, isSensitiveSourceName, scanCredentialText } from './source-inputs';
import { validateV2Package } from './validate';
import { sdkSourceIssue } from './vendor-sdk';

type Issue = { code: string; file: string; message: string };
type Inventory = { path: string; bytes: number }[];

const omissionMessages: Record<SourceOmissionReason, string> = {
    'local-metadata': 'Private OR3 project metadata stays out of both archives.',
    symlink:
        'This tracked symlink is excluded. Replace it with a regular file inside the plugin or remove the link from Git.',
    credential:
        'This tracked file looks like a credential and is excluded. Remove private data from the repository and rotate any exposed credentials.',
    generated:
        'This tracked file is in a reserved output or dependency directory and is excluded. Move required inputs into a source directory or remove generated output from Git.',
    ignored:
        'This tracked file matches a Git ignore rule and is excluded. Remove the rule for a required public file or remove private content from the Git index.',
    missing:
        'Git lists this path but the checkout has no regular file to include. Restore it, replace any submodule with regular files, or commit its removal.',
};

/** Offline preview. Frozen archive sizes and paths come from candidate --verify --inventory. */
export async function checkMarketplace(packageRoot: string) {
    const root = resolve(packageRoot);
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const source = probeGitSourceControl(root);
    const manifestFile = 'or3.manifest.json';
    const packageFiles: Inventory = [];
    const sourceFiles: Inventory = [];
    const excludedFiles: string[] = [];
    let manifest: Record<string, unknown> = {};
    let profile: string | null = null;
    try {
        manifest = readJsonObject(join(root, manifestFile));
        profile =
            manifest.trust === 'isolated-client'
                ? PORTABLE_PROFILE_ID
                : manifest.trust === 'trusted-host'
                  ? 'or3-trusted-host-v2'
                  : null;
        if (!profile)
            issues.push({
                code: 'profile-unsupported',
                file: manifestFile,
                message: 'Choose a supported portable or trusted-host runtime.',
            });
        if (!isSpdxExpression(manifest.license)) {
            const edit = existsSync(join(root, '.authoring/profile.config.mjs'))
                ? 'Set license on baseManifest in .authoring/profile.config.mjs and run bun run profile:generate.'
                : 'Set license in or3.manifest.json.';
            issues.push({
                code: 'license-invalid',
                file: manifestFile,
                message: `Choose your SPDX license expression (up to 128 characters). ${edit}`,
            });
        }
        if (source.dirty && profile === PORTABLE_PROFILE_ID) {
            issues.push({
                code: 'source-dirty',
                file: '.',
                message:
                    'Commit the files you want to publish and start from a clean Git checkout. Local development snapshots cannot qualify.',
            });
        }
        // Until the first commit, preview the same untracked inputs used by
        // the watcher while retaining the release blocker above.
        const snapshot = collectSourceSnapshot(root, [], {
            requireTrackedManifest: true,
            development: source.revision === 'untracked' && profile === PORTABLE_PROFILE_ID,
        });
        const inputs = new Set(snapshot.files);
        const excluded = new Set([...snapshot.excludedFiles, ...snapshot.excludedSecrets]);
        for (const { file, reason } of snapshot.trackedOmissions) {
            excluded.add(file);
            const target = reason === 'local-metadata' ? warnings : issues;
            target.push({
                code: `source-${reason}`,
                file,
                message: omissionMessages[reason],
            });
        }
        excludedFiles.push(...[...excluded].sort());
        const inventoryEntry = (path: string) => ({
            path,
            bytes: statSync(join(root, path)).size,
        });
        let bytesLeft = 32 * 1024 * 1024;
        for (const path of snapshot.files) {
            const file = inventoryEntry(path);
            sourceFiles.push(file);
            bytesLeft -= file.bytes;
            if (bytesLeft >= 0 && containsCredentials(path, readFileSync(join(root, path)))) {
                issues.push({
                    code: 'source-credential-content',
                    file: path,
                    message:
                        'Remove embedded credentials and rotate exposed keys. Use environment references for local registry access.',
                });
            }
            if (isSensitiveSourceName(path))
                warnings.push({
                    code: 'source-sensitive-name',
                    file: path,
                    message:
                        'This source file will be public. Check it for embedded credentials before submission.',
                });
        }
        for (const file of listPackageFiles(root, {
            inputs,
            shippableOnly: true,
        })) {
            packageFiles.push(inventoryEntry(posix(relative(root, file))));
        }
        for (const [file, message] of [
            ['LICENSE', 'Include the full license text for your plugin.'],
            [
                'THIRD_PARTY_NOTICES',
                'List the notices for bundled dependencies, or state that there are none if applicable.',
            ],
        ] as const) {
            if (snapshot.trackedOmissions.some((omission) => omission.file === file)) continue;
            const entry = packageFiles.find((item) => item.path === file);
            if (!entry || entry.bytes > 512 * 1024 || !readFileSync(join(root, file), 'utf8').trim()) {
                issues.push({
                    code: file === 'LICENSE' ? 'license-file-invalid' : 'notices-invalid',
                    file,
                    message: `Add and track a nonempty ${file} file at the package root (up to 512 KiB). ${message}`,
                });
            }
        }
        if (
            sourceFiles.length > 2048 ||
            sourceFiles.reduce((sum, file) => sum + file.bytes, 0) > 32 * 1024 * 1024
        ) {
            issues.push({
                code: 'source-too-large',
                file: '.',
                message:
                    'Reduce source.zip to at most 2,048 files and 32 MiB. Remove generated files or large assets from the plugin directory.',
            });
        }
        if (existsSync(join(root, 'package.json'))) {
            const message = sdkSourceIssue(root, inputs);
            if (message)
                issues.push({
                    code: 'sdk-source-not-portable',
                    file: 'package.json',
                    message,
                });
        }
        const { result } = await validateV2Package(root, inputs);
        if (result.status === 'nonconformant') {
            for (const { code, file, message } of result.issues) {
                // Validation quotes source literals. Shared preflight logs should not
                // include arbitrary import paths, query strings or embedded tokens.
                const hint =
                    code === 'unresolved-bare-import'
                        ? 'Replace the unsupported bare import with a local module or an allowed host external.'
                        : code === 'private-host-import'
                          ? 'Replace the private host import with a public SDK entry point or a local module.'
                          : null;
                issues.push({
                    code,
                    file,
                    message: hint ? `${hint} Run or3-plugin validate . locally to see the import.` : message,
                });
            }
        } else if (result.status !== 'conformant') {
            issues.push({
                code: 'validation-failed',
                file: manifestFile,
                message: 'Run or3-plugin validate . to check this package.',
            });
        }
    } catch (error) {
        issues.push({
            code: 'preflight-failed',
            file: '.',
            message:
                error instanceof Error && !(error instanceof SyntaxError)
                    ? error.message
                    : 'Cannot read the package. Check the root and manifest.',
        });
    }
    // A path itself can contain a token. Do not repeat it in an error,
    // excluded-path list, or an otherwise safe inventory.
    const safe = (value: string) => (scanCredentialText(value).length ? '[credential removed]' : value);
    const redact = (issue: Issue) => ({ ...issue, file: safe(issue.file), message: safe(issue.message) });
    const inventory = (entry: Inventory[number]) => ({ ...entry, path: safe(entry.path) });
    return {
        status: issues.length ? 'blocked' : 'ready',
        pluginId: typeof manifest.id === 'string' ? safe(manifest.id) : null,
        version: typeof manifest.version === 'string' ? safe(manifest.version) : null,
        profile,
        source,
        issues: issues.map(redact),
        warnings: warnings.map(redact),
        excludedFiles: excludedFiles.map(safe),
        packageFiles: packageFiles.map(inventory),
        sourceFiles: sourceFiles.map(inventory),
    };
}
