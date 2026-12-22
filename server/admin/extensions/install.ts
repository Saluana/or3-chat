/**
 * @module server/admin/extensions/install.ts
 *
 * Purpose:
 * Core installation engine for OR3 extensions. Handles secure extraction,
 * validation, and safe replacement of extension packages.
 *
 * Architecture:
 * - **Atomic Installation**: Extracts archives into a `.tmp` directory first.
 *   Only renames/replaces the target directory if all validations pass.
 * - **Bounded Extraction**: Validates ZIP records and caps inflation before staging.
 * - **Zip Slip Protection**: Enforces strict path normalization and resolve
 *   checks to prevent directory traversal attacks.
 * - **Resource Gating**: Enforces limits on file count, compressed size, and
 *   unpacked total size.
 *
 * Responsibilities:
 * - Validate `or3.manifest.json` early in the extraction process.
 * - Enforce file extension allow-lists to block malicious binaries.
 * - Handle nested directory prefixes within archives (common in GitHub exports).
 */
import { promises as fs } from 'node:fs';
import { verifyCanonicalPackageEntries } from '@or3/plugin-sdk/package-tree';
import { dirname, join, normalize, resolve, extname, sep } from 'node:path';
import { readFileZipEntries } from '@or3/plugin-sdk/package-archive';
import type { ExtensionKind, Or3ExtensionManifest } from './types';
import { NewExtensionIdSchema, Or3ExtensionManifestSchema } from './types';
import { ensureExtensionsDirs, EXTENSIONS_BASE_DIR, getKindDir } from './paths';
import { removeSyncedThemeFromApp, syncInstalledThemeToApp } from './theme-install-sync';
import { validateThemeDefinition } from '../../../app/theme/_shared/validate-theme';
import { parseDeclarativeTheme } from './declarative-theme-schema';

/**
 * Purpose:
 * Defines security and operational limits for extension installations.
 */
export type ExtensionInstallLimits = {
    /** Maximum allowed size for the uploaded .zip file. */
    maxZipBytes: number;
    /** Maximum number of files permitted within the archive. */
    maxFiles: number;
    /** Maximum total size of all files after extraction. */
    maxTotalBytes: number;
    /** List of permitted file extensions (e.g., ['.js', '.css']). */
    allowedExtensions: string[];
};

/**
 * Purpose:
 * Strict default limits to prevent DoS or accidental disk exhaustion.
 */
const DEFAULT_LIMITS: ExtensionInstallLimits = {
    maxZipBytes: 25 * 1024 * 1024,
    maxFiles: 2000,
    maxTotalBytes: 200 * 1024 * 1024,
    allowedExtensions: [
        '.js',
        '.mjs',
        '.cjs',
        '.ts',
        '.tsx',
        '.vue',
        '.json',
        '.css',
        '.scss',
        '.sass',
        '.less',
        '.md',
        '.txt',
        '.svg',
        '.png',
        '.jpg',
        '.jpeg',
        '.gif',
        '.webp',
        '.ico',
        '.ttf',
        '.otf',
        '.woff',
        '.woff2',
        '.map',
    ],
};

/**
 * Purpose:
 * Structured conflict error so API layers can map to HTTP 409.
 */
export class ExtensionAlreadyInstalledError extends Error {
    readonly code = 'EXTENSION_ALREADY_INSTALLED' as const;

    constructor(id: string) {
        super(`Extension already installed: ${id}`);
        this.name = 'ExtensionAlreadyInstalledError';
    }
}

/**
 * Purpose:
 * Low-level validation to block directory traversal attempts.
 * Throws if the path escaping its root.
 */
function ensureSafePath(path: string) {
    if (path.includes('..')) throw new Error('Invalid archive path');
    if (path.startsWith('/')) throw new Error('Invalid archive path');
    if (/^[A-Za-z]:/.test(path)) throw new Error('Invalid archive path');
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await fs.access(path);
        return true;
    } catch (error) {
        if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            (error as { code?: string }).code === 'ENOENT'
        ) {
            return false;
        }
        throw error;
    }
}

/**
 * Purpose:
 * Cleans zip entry keys for consistent internal handling.
 */
function normalizeEntryKey(key: string): string {
    let normalized = key.replace(/\0/g, '');
    normalized = normalized.replace(/\\/g, '/');
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2);
    }
    return normalized;
}

/**
 * Purpose:
 * Determines the directory prefix if an extension is nested inside a folder in the zip.
 */
function computePrefix(manifestPath: string): string {
    const dir = dirname(manifestPath);
    if (dir === '.' || dir === '/') return '';
    return dir.endsWith('/') ? dir : `${dir}/`;
}

// Use the SDK's bounded ZIP decoder even for initial inspection. Legacy exports
// can wrap the entire package in a directory, so verify the canonical tree
// after removing that prefix. No ZIP metadata controls filesystem permissions.
async function readExtensionArchive(buffer: Buffer, limits: ExtensionInstallLimits) {
    if (buffer.byteLength > limits.maxZipBytes) throw new Error('Zip exceeds maximum allowed size');
    const bounds = {
        maximumEntries: limits.maxFiles * 2 + 1, // include explicit directory records
        maximumFileBytes: limits.maxTotalBytes,
        maximumPackageBytes: limits.maxTotalBytes,
    };
    const entries = await readFileZipEntries(buffer, { limits: bounds }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'path-traversal') {
            throw new Error('Invalid archive path');
        }
        throw error;
    });
    if (entries.length > limits.maxFiles) throw new Error('Too many files in extension');
    const files = entries.map(({ path, bytes }) => ({ path: normalizeEntryKey(path), bytes }));
    const manifests = files.filter(({ path }) => path.split('/').pop() === 'or3.manifest.json');
    const entry = manifests[0];
    if (!entry) throw new Error('Missing or3.manifest.json');
    if (manifests.length !== 1) throw new Error('Duplicate archive entry');
    ensureSafePath(entry.path);
    let json: unknown;
    try {
        json = JSON.parse(Buffer.from(entry.bytes).toString('utf8'));
    } catch {
        throw new Error('Invalid manifest');
    }
    const parsed = Or3ExtensionManifestSchema.safeParse(json);
    if (!parsed.success || !NewExtensionIdSchema.safeParse(parsed.data.id).success) {
        throw new Error('Invalid manifest');
    }
    const prefix = computePrefix(entry.path);
    const tree = files.map(({ path, bytes }) => {
        if (!path.startsWith(prefix)) throw new Error('Archive contains files outside the package root');
        const relative = path.slice(prefix.length);
        ensureSafePath(relative);
        const name = normalize(relative);
        ensureSafePath(name);
        const extension = extname(name).toLowerCase();
        const base = name.split(sep).pop()?.toLowerCase() ?? '';
        if (extension ? !limits.allowedExtensions.includes(extension)
            : !['readme', 'license', 'notice', 'changelog', 'third_party_notices'].includes(base)) {
            throw new Error(`Extension type not allowed: ${extension}`);
        }
        return { path: name.split(sep).join('/'), kind: 'file' as const, mode: 0o644, bytes };
    });
    verifyCanonicalPackageEntries(tree, { limits: bounds });
    return { manifest: parsed.data, tree };
}

export async function inspectExtensionArchive(buffer: Buffer, limits = DEFAULT_LIMITS): Promise<Or3ExtensionManifest> {
    return (await readExtensionArchive(buffer, limits)).manifest;
}

async function extractArchiveToStaging(
    tree: Awaited<ReturnType<typeof readExtensionArchive>>['tree'],
    stagingRoot: string,
    directoryMode?: number
) {
    const seenPaths = new Set<string>();
    for (const { path, bytes } of tree) {
        const target = resolve(stagingRoot, path);
        if (!target.startsWith(`${stagingRoot}${sep}`)) throw new Error('Invalid archive path');
        await fs.mkdir(dirname(target), { recursive: true, mode: directoryMode });
        await fs.writeFile(target, bytes, { flag: 'wx' });
        seenPaths.add(path);
    }
    return seenPaths;
}

export interface StagedV2PluginPackage {
    readonly manifest: Extract<Or3ExtensionManifest, { manifestVersion: 2 }>;
    readonly sourceRoot: string;
    cleanup(): Promise<void>;
}

/**
 * Extracts a V2 plugin into a private staging directory for immutable package
 * verification. It intentionally never writes `extensions/plugins/<id>`.
 */
export async function stageV2PluginPackageFromZip(
    buffer: Buffer,
    limits: ExtensionInstallLimits = DEFAULT_LIMITS
): Promise<StagedV2PluginPackage> {
    await ensureExtensionsDirs();
    if (buffer.byteLength > limits.maxZipBytes) {
        throw new Error('Zip exceeds maximum allowed size');
    }
    const { manifest, tree } = await readExtensionArchive(buffer, limits);
    if (
        manifest.kind !== 'plugin' ||
        !('manifestVersion' in manifest) ||
        (manifest.manifestVersion as unknown) !== 2
    ) {
        throw new Error('Manifest V2 plugin package required');
    }

    const stagingToken = `${manifest.id}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sourceRoot = join(EXTENSIONS_BASE_DIR, '.tmp', `v2-stage-${stagingToken}`);
    await fs.mkdir(sourceRoot, { recursive: true, mode: 0o700 });

    try {
        await extractArchiveToStaging(tree, sourceRoot, 0o700);
        return Object.freeze({
            manifest,
            sourceRoot,
            cleanup: () => fs.rm(sourceRoot, { recursive: true, force: true }),
        });
    } catch (error) {
        await fs.rm(sourceRoot, { recursive: true, force: true });
        throw error;
    }
}

/**
 * Purpose:
 * Orchestrates the full extension installation process from a Buffer.
 *
 * Behavior:
 * 1. Checks pre-extraction limits (compressed size).
 * 2. Extracts and validates the manifest.
 * 3. Prepares a temporary staging directory.
 * 4. Extracts all files while checking inline limits (file count, total size, extensions).
 * 5. Atomically replaces any existing extension directory with the new one.
 *
 * @param buffer - The raw binary data of the .zip file.
 * @param force - If true, replaces existing extensions; otherwise throws.
 * @param limits - User-provided or default limits.
 * @returns The manifest of the successfully installed extension.
 *
 * @throws Error on manifest violations, security checks, or resource limits.
 */
export async function installExtensionFromZip(
    buffer: Buffer,
    force: boolean,
    limits: ExtensionInstallLimits = DEFAULT_LIMITS,
    expectedKind?: ExtensionKind
): Promise<Or3ExtensionManifest> {
    await ensureExtensionsDirs();

    if (buffer.byteLength > limits.maxZipBytes) {
        throw new Error('Zip exceeds maximum allowed size');
    }

    const { manifest, tree } = await readExtensionArchive(buffer, limits);

    if (expectedKind && manifest.kind !== expectedKind) {
        throw new Error(
            `Extension kind mismatch: expected ${expectedKind}, received ${manifest.kind}`
        );
    }

    if (manifest.kind === 'theme' && !/^[a-z][a-z0-9-]*$/.test(manifest.id)) {
        throw new Error('Theme id must use lower-kebab-case');
    }

    const kindDir = getKindDir(manifest.kind);
    const root = resolve(EXTENSIONS_BASE_DIR, kindDir);
    const targetDir = resolve(root, manifest.id);
    if (dirname(targetDir) !== root || targetDir === root) throw new Error('Invalid extension target');
    const stagingToken = `${manifest.id}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const tmpDir = join(EXTENSIONS_BASE_DIR, '.tmp', `stage-${stagingToken}`);
    const backupDir = join(EXTENSIONS_BASE_DIR, '.tmp', `backup-${stagingToken}`);

    const targetExists = await pathExists(targetDir);
    if (targetExists && !force) {
        throw new ExtensionAlreadyInstalledError(manifest.id);
    }

    await fs.mkdir(tmpDir, { recursive: true });

    let swapped = false;
    let backedUp = false;

    try {
        const seenPaths = await extractArchiveToStaging(tree, tmpDir);

        if (manifest.kind === 'theme') {
            const declarativePath = join(tmpDir, 'or3.theme.json');
            const sourcePath = join(tmpDir, 'theme.ts');
            if (manifest.themeTrust === 'declarative') {
                const disallowedCodeExtensions = new Set([
                    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.vue',
                    '.scss', '.sass', '.less',
                ]);
                if ([...seenPaths].some((path) => disallowedCodeExtensions.has(extname(path).toLowerCase()))) {
                    throw new Error('Declarative themes cannot contain executable code');
                }
                let rawDefinition: unknown;
                try {
                    rawDefinition = JSON.parse(
                        await fs.readFile(declarativePath, 'utf8')
                    );
                } catch {
                    throw new Error('Declarative theme requires valid or3.theme.json');
                }
                const definition = parseDeclarativeTheme(rawDefinition);
                if (definition.name !== manifest.id) {
                    throw new Error('Theme definition name must match manifest id');
                }
                const validation = validateThemeDefinition(definition);
                if (!validation.valid) {
                    throw new Error(
                        `Invalid declarative theme: ${validation.errors
                            .map((error) => error.message)
                            .join('; ')}`
                    );
                }
                await fs.writeFile(
                    sourcePath,
                    `export default ${JSON.stringify(definition, null, 2)};\n`,
                    'utf8'
                );
            } else {
                try {
                    await fs.access(sourcePath);
                } catch {
                    throw new Error('Trusted code theme requires theme.ts');
                }
            }
        }

        // Atomic-ish swap: backup current -> move staging into place -> drop backup.
        if (targetExists) {
            await fs.rename(targetDir, backupDir);
            backedUp = true;
        }
        await fs.rename(tmpDir, targetDir);
        swapped = true;

        if (manifest.kind === 'theme') {
            try {
                await syncInstalledThemeToApp(manifest.id, targetDir);
            } catch (error) {
                // Restore previous install if theme sync fails after swap.
                await fs.rm(targetDir, { recursive: true, force: true });
                if (backedUp) {
                    await fs.rename(backupDir, targetDir);
                    backedUp = false;
                    // A staged swap normally leaves the previous projection intact.
                    // Rebuild it from the restored source if publication was interrupted.
                    try {
                        await syncInstalledThemeToApp(manifest.id, targetDir);
                    } catch (restoreError) {
                        throw new AggregateError(
                            [error, restoreError],
                            `${error instanceof Error ? error.message : 'Theme sync failed'}. Could not re-sync the restored theme.`
                        );
                    }
                } else {
                    await removeSyncedThemeFromApp(manifest.id);
                }
                throw error;
            }
        }

        if (backedUp) {
            await fs.rm(backupDir, { recursive: true, force: true });
            backedUp = false;
        }

        return manifest;
    } catch (error) {
        if (!swapped) {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
        if (backedUp) {
            // Staging rename failed or post-swap work failed before cleanup:
            // restore the previous working version when possible.
            if (swapped && (await pathExists(targetDir))) {
                await fs.rm(targetDir, { recursive: true, force: true });
            }
            if (!(await pathExists(targetDir)) && (await pathExists(backupDir))) {
                await fs.rename(backupDir, targetDir);
            } else {
                await fs.rm(backupDir, { recursive: true, force: true });
            }
        }
        throw error;
    }
}

/**
 * Purpose:
 * Merges user-provided limits with the system defaults.
 */
export function resolveExtensionInstallLimits(
    overrides?: Partial<ExtensionInstallLimits>
): ExtensionInstallLimits {
    const toFinite = (value?: number) =>
        Number.isFinite(value) ? (value as number) : undefined;
    const normalizeExtensions = (list: string[] | undefined) =>
        list
            ? list
                  .map((ext) => ext.trim().toLowerCase())
                  .filter(Boolean)
                  .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
            : undefined;
    return {
        maxZipBytes:
            toFinite(overrides?.maxZipBytes) ?? DEFAULT_LIMITS.maxZipBytes,
        maxFiles: toFinite(overrides?.maxFiles) ?? DEFAULT_LIMITS.maxFiles,
        maxTotalBytes:
            toFinite(overrides?.maxTotalBytes) ??
            DEFAULT_LIMITS.maxTotalBytes,
        allowedExtensions:
            normalizeExtensions(overrides?.allowedExtensions) ??
            DEFAULT_LIMITS.allowedExtensions,
    };
}
