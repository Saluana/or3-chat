import { constants, copyFileSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { isValidVersionRange } from '../semver-range';
import { assertPackageRoot, ensureDir, posix, readJsonObject, writeStableJson } from './shared';

const SDK = '@or3/plugin-sdk';
const ARCHIVE = '.vendor/or3-plugin-sdk.tgz';
const MIGRATION =
    'Run or3-plugin vendor-sdk . --sdk-source <sdk.tgz>, then bun install. Commit package.json, .vendor/or3-plugin-sdk.tgz and the lockfile.';

/** Keep the dependency in the source archive and outside the runtime package. */
export function copySdkArchive(root: string, sdkSource: string): string {
    const source = resolve(sdkSource.replace(/^file:/, ''));
    if (!statSync(source, { throwIfNoEntry: false })?.isFile() || !/\.(tgz|tar\.gz)$/i.test(source)) {
        throw new Error('Pass an existing SDK .tgz or .tar.gz file to --sdk-source.');
    }
    const vendor = resolve(root, '.vendor');
    ensureDir(vendor);
    if (!lstatSync(vendor).isDirectory()) throw new Error('Refusing to write through a .vendor symlink.');
    const destination = resolve(root, ARCHIVE);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing) {
        if (!existing.isFile() || !readFileSync(source).equals(readFileSync(destination))) {
            throw new Error(
                `Refusing to overwrite ${ARCHIVE}. Move the old archive before changing SDK versions.`
            );
        }
    } else {
        copyFileSync(source, destination, constants.COPYFILE_EXCL);
    }
    return `file:${ARCHIVE}`;
}

export function vendorSdk(packageRoot: string, sdkSource: string) {
    const root = assertPackageRoot(packageRoot);
    const path = resolve(root, 'package.json');
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular package.json file.');
    const pkg = readJsonObject(path);
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const value = pkg[section];
        if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
            throw new Error(`Expected ${section} to be an object in package.json.`);
        }
    }
    const dependencies = pkg.dependencies as Record<string, unknown> | undefined;
    const devDependencies = pkg.devDependencies as Record<string, unknown> | undefined;
    const peers = pkg.peerDependencies as Record<string, unknown> | undefined;
    const dependency = dependencies?.[SDK];
    const peer = peers?.[SDK];
    // The host reads compatibility from dependencies or peerDependencies.
    // A file spec belongs only in devDependencies, where Bun installs it.
    const local = typeof dependency === 'string' && /^(?:file:|link:|\.|\/|[a-z]:[\\/])/i.test(dependency);
    if (peer !== undefined && dependency !== undefined && !local && peer !== dependency) {
        throw new Error(
            'Resolve the different @or3/plugin-sdk ranges in dependencies and peerDependencies before vendoring.'
        );
    }
    const range = peer === undefined ? dependency : peer;
    if (typeof range !== 'string' || !range.trim() || !isValidVersionRange(range)) {
        throw new Error(
            'Set a supported @or3/plugin-sdk SemVer range in peerDependencies in package.json before vendoring.'
        );
    }
    const spec = copySdkArchive(root, sdkSource);
    if (dependencies) delete dependencies[SDK];
    pkg.peerDependencies = { ...peers, [SDK]: range };
    pkg.devDependencies = { ...devDependencies, [SDK]: spec };
    writeStableJson(path, pkg);
    return {
        root,
        sdkSource: spec,
        next: 'Run bun install and commit package.json, .vendor/or3-plugin-sdk.tgz and the lockfile.',
    };
}

export function sdkSourceIssue(root: string, files?: ReadonlySet<string>): string | undefined {
    const pkg = readJsonObject(resolve(root, 'package.json'));
    for (const section of ['dependencies', 'devDependencies']) {
        const spec = (pkg[section] as Record<string, unknown> | undefined)?.[SDK];
        if (typeof spec !== 'string' || !/^(?:file:|link:|workspace:|\.|\/|[a-z]:[\\/])/i.test(spec))
            continue;
        const path = spec.replace(/^file:/, '');
        const target = resolve(root, path);
        const name = posix(relative(root, target));
        if (
            !isAbsolute(path) &&
            !name.startsWith('../') &&
            /\.(tgz|tar\.gz)$/i.test(name) &&
            lstatSync(target, { throwIfNoEntry: false })?.isFile()
        ) {
            if (files && !files.has(name)) {
                return `The SDK archive "${name}" is absent from the source inventory. Check Git ignore rules and include a regular archive inside the plugin directory.`;
            }
            if (files && !files.has('bun.lock') && !files.has('bun.lockb')) {
                return 'Run bun install and commit the Bun lockfile so a clean checkout can install the vendored SDK.';
            }
            continue;
        }
        return `The SDK dependency must be available in a clean clone. ${MIGRATION}`;
    }
}
