import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const baseFile = 'package-lock.json';
export const clerkOverlayFile = 'package-lock.clerk-sqlite-s3.overlay.json';

async function readJson(path) {
    return JSON.parse(await readFile(path, 'utf8'));
}

function checkNpmLock(lock) {
    if (lock.lockfileVersion !== 3 || !lock.version || lock.packages?.['']?.version !== lock.version) {
        throw new Error('Expected an npm v3 lock with matching release and root package versions.');
    }
}

// Only these two fields track the app release. Every transitive version,
// resolved URL, integrity and optional/platform flag remains in the digest.
function withReleaseVersion(lock, version) {
    return {
        ...lock,
        version,
        packages: { ...lock.packages, '': { ...lock.packages[''], version } },
    };
}

function graphDigest(lock) {
    return createHash('sha256').update(JSON.stringify(withReleaseVersion(lock, null))).digest('hex');
}

function applyClerkOverlay(base, overlay) {
    checkNpmLock(base);
    const removed = new Set(overlay.remove);
    const entries = [];
    for (const [path, entry] of Object.entries(base.packages)) {
        if (removed.has(path)) continue;
        entries.push([path, overlay.replace[path] ?? entry]);
        if (Object.hasOwn(overlay.insertAfter, path)) {
            entries.push(...Object.entries(overlay.insertAfter[path]));
        }
    }
    const lock = withReleaseVersion({ ...base, packages: Object.fromEntries(entries) }, base.version);
    if (graphDigest(lock) !== overlay.sha256) {
        throw new Error('Clerk profile lock digest mismatch. Regenerate the overlay from the intended full npm lock (docs/releasing.md).');
    }
    return lock;
}

export async function readDockerLock(root, profile) {
    const base = await readJson(resolve(root, baseFile));
    if (profile === 'basic-sqlite-fs') return base;
    if (profile !== 'clerk-sqlite-s3') throw new Error(`Unsupported Docker provider profile: ${profile}`);
    return applyClerkOverlay(base, await readJson(resolve(root, clerkOverlayFile)));
}

// Keep npm's package order without storing the complete list of shared paths.
// New or reordered records are anchored to their preceding inherited record.
function createClerkOverlay(base, full) {
    checkNpmLock(base);
    checkNpmLock(full);
    if (base.version !== full.version) throw new Error('Both npm locks must use the same app release version.');
    const basePackages = withReleaseVersion(base, null).packages;
    const fullPackages = withReleaseVersion(full, null).packages;
    const positions = new Map(Object.keys(basePackages).map((path, index) => [path, index]));
    const inherited = new Set();
    const replace = {};
    const insertAfter = {};
    let anchor = '';
    let previous = -1;
    for (const [path, entry] of Object.entries(fullPackages)) {
        const position = positions.get(path);
        if (position !== undefined && position > previous) {
            inherited.add(path);
            anchor = path;
            previous = position;
            if (JSON.stringify(entry) !== JSON.stringify(basePackages[path])) replace[path] = entry;
        } else {
            (insertAfter[anchor] ??= {})[path] = entry;
        }
    }
    const remove = Object.keys(basePackages).filter(path => !inherited.has(path));
    const overlay = { sha256: graphDigest(full), remove, replace, insertAfter };
    // Verify the exact result before replacing the previously frozen overlay.
    if (JSON.stringify(applyClerkOverlay(base, overlay)) !== JSON.stringify(full)) {
        throw new Error('Cannot reproduce the supplied npm lock from the base lock.');
    }
    return overlay;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [command, input, ...extra] = process.argv.slice(2);
    if (command !== 'record' || !input || extra.length) {
        throw new Error('Usage: bun scripts/docker/profile-lock.mjs record <complete Clerk npm lock>');
    }
    const overlay = createClerkOverlay(await readJson(baseFile), await readJson(input));
    const temporary = `${clerkOverlayFile}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(overlay, null, 2) + '\n', { flag: 'wx' });
        await rename(temporary, clerkOverlayFile);
    } finally {
        await rm(temporary, { force: true });
    }
}
