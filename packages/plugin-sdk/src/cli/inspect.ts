import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { verifyPackageTree } from '../package-tree';
import {
    preflightPluginStateCompatibility,
    type PluginStateCompatibilityPolicy,
    type PluginStatePreflightResult,
} from '../state-compatibility';
import { readPackageZip } from './archive';
import { checkV2PackageConformance, moduleSpecifiers } from './conformance';
import {
    assertPackageRoot,
    listPackageFiles,
    materializePackTree,
    posix,
    readJsonObject,
} from './shared';

export interface InspectCommandResult {
    readonly root: string;
    readonly manifest: Record<string, unknown>;
    readonly moduleGraph: readonly {
        readonly file: string;
        readonly imports: readonly string[];
    }[];
    readonly digest: string;
    readonly manifestDigest: string;
    readonly grants: readonly string[];
    readonly trust: string | null;
    readonly stateCompatibility: PluginStateCompatibilityPolicy | null;
    readonly statePreflight: PluginStatePreflightResult | null;
    readonly conformanceStatus: string;
    /** True when this inspection did not import/execute plugin modules. */
    readonly importedPluginCode: false;
}

const CODE_FILE = /\.[cm]?[jt]sx?$/;

function parseStateCompatibility(raw: unknown): PluginStateCompatibilityPolicy | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const value = raw as Record<string, unknown>;
    const reads = value.reads;
    if (
        typeof value.version !== 'number' ||
        !reads ||
        typeof reads !== 'object' ||
        Array.isArray(reads) ||
        typeof (reads as { minimum?: unknown }).minimum !== 'number' ||
        typeof (reads as { maximum?: unknown }).maximum !== 'number' ||
        (value.rollback !== 'safe' &&
            value.rollback !== 'migration-required' &&
            value.rollback !== 'unsupported')
    ) {
        return null;
    }
    const { minimum, maximum } = reads as { minimum: number; maximum: number };
    if (value.version < minimum || value.version > maximum) return null;
    return {
        version: value.version,
        reads: { minimum, maximum },
        rollback: value.rollback,
    };
}

/** Reads the manifest and the shipped runtime module graph for a package root. */
function readManifestAndGraph(root: string): Pick<InspectCommandResult, 'manifest' | 'moduleGraph'> {
    const manifest = readJsonObject(resolve(root, 'or3.manifest.json'));
    const moduleGraph = listPackageFiles(root, { shippableOnly: true })
        .filter((file) => CODE_FILE.test(file))
        .map((file) => ({
            file: posix(relative(root, file)),
            imports: Object.freeze(moduleSpecifiers(readFileSync(file, 'utf8'))),
        }));
    return { manifest, moduleGraph: Object.freeze(moduleGraph) };
}

/**
 * Report the source manifest and module graph, but verify the exact tree the
 * packer would ship. Archives already contain that tree and must be reviewed
 * as extracted. The repository CLI supplies its host conformance checker.
 */
export async function inspectV2Package(
    input: string,
    options: { readonly repoRoot?: string } = {},
    checkConformance = checkV2PackageConformance
): Promise<InspectCommandResult> {
    const root = resolve(input);
    const stats = statSync(root);
    const isDirectory = stats.isDirectory();
    if (!isDirectory && !stats.isFile()) {
        throw new Error(`Package input is neither a directory nor an archive: ${input}`);
    }

    const source = isDirectory ? readManifestAndGraph(assertPackageRoot(root)) : null;
    const artifactRoot = mkdtempSync(
        resolve(tmpdir(), isDirectory ? 'or3-inspect-pack-' : 'or3-inspect-archive-')
    );
    try {
        if (isDirectory) {
            materializePackTree(root, artifactRoot);
        } else {
            await readPackageZip(readFileSync(root), { extractDirectory: artifactRoot });
        }
        const { manifest, moduleGraph } = source ?? readManifestAndGraph(assertPackageRoot(artifactRoot));
        const verification = await verifyPackageTree(artifactRoot);
        const conformance = await checkConformance(artifactRoot, { ...options, mode: 'artifact' });
        const grants = Array.isArray(manifest.requestedGrants)
            ? manifest.requestedGrants.filter((entry): entry is string => typeof entry === 'string')
            : [];
        const stateCompatibility = parseStateCompatibility(manifest.stateCompatibility);
        return {
            root,
            manifest,
            moduleGraph,
            digest: verification.digest,
            manifestDigest: verification.manifestDigest,
            grants: Object.freeze(grants),
            trust: typeof manifest.trust === 'string' ? manifest.trust : null,
            stateCompatibility,
            statePreflight: stateCompatibility
                ? preflightPluginStateCompatibility({
                      operation: 'install',
                      storedStateVersion: null,
                      target: stateCompatibility,
                  })
                : null,
            conformanceStatus: conformance.status,
            importedPluginCode: false,
        };
    } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
    }
}
