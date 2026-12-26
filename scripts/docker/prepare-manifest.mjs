#!/usr/bin/env node
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync as readFileSyncCallback } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const versionFile = process.env.OR3_FIRST_PARTY_VERSIONS_FILE ?? resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../packages/create-or3-chat/first-party-versions.json',
);
if (!existsSync(versionFile)) {
    throw new Error(`First-party version contract is missing at ${versionFile}.`);
}
const qualifiedVersions = JSON.parse(readFileSyncCallback(versionFile, 'utf8'));

// Closed set of provider combinations; launch qualification is tracked separately.
export function dockerProfile(value = process.env.OR3_DOCKER_PROFILE ?? 'basic-sqlite-fs') {
    if (value !== 'basic-sqlite-fs' && value !== 'clerk-sqlite-s3') {
        throw new Error(`Unsupported Docker provider profile: ${value}`);
    }
    return value;
}

export function inactiveDockerProviders(profile) {
    return dockerProfile(profile) === 'basic-sqlite-fs'
        ? ['or3-provider-clerk', 'or3-provider-convex', 'or3-provider-s3']
        : ['or3-provider-basic-auth', 'or3-provider-convex', 'or3-provider-fs'];
}

export function prepareDockerManifest(input, profile = dockerProfile()) {
    const manifest = structuredClone(input);
    // Docker copies the vault runtime from a digest-pinned image.
    for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
        if (name.startsWith('@oven/bun-')) delete manifest.optionalDependencies[name];
    }
    if (!Object.keys(manifest.optionalDependencies ?? {}).length) delete manifest.optionalDependencies;
    for (const [name, version] of Object.entries(qualifiedVersions)) {
        if (name in (manifest.dependencies ?? {})) {
            manifest.dependencies[name] = version;
        }
    }

    // Basic Auth 0.0.13's published Kit peer still says v3, although its
    // module supports this Nuxt 4 host. Qualify it against the same pinned Kit.
    // Keep this npm-only peer correction out of Bun, which ignores nested overrides.
    if (manifest.dependencies?.['or3-provider-basic-auth'] === '0.0.13') {
        manifest.overrides = {
            ...manifest.overrides,
            'or3-provider-basic-auth': { '@nuxt/kit': '$@nuxt/kit' },
        };
    }

    for (const name of inactiveDockerProviders(profile)) {
        delete manifest.dependencies?.[name];
    }
    // Only the versioned S3 server profile imports this SDK directly.
    if (profile === 'basic-sqlite-fs') delete manifest.dependencies?.['@aws-sdk/client-s3'];
    for (const name of ['convex']) {
        delete manifest.devDependencies?.[name];
    }

    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
        if (
            typeof version === 'string' &&
            version.startsWith('file:') &&
            !(name === '@or3/plugin-sdk' && version === 'file:./packages/plugin-sdk')
        ) {
            throw new Error(
                `Docker dependency ${name} is not registry-clean: ${version}`
            );
        }
    }

    return manifest;
}

// patch-package aborts when a patch targets a package that is not installed.
// Drop the patches for the providers this profile pruned from the manifest.
export async function pruneInactiveProviderPatches(patchesDir, profile = dockerProfile()) {
    const inactive = inactiveDockerProviders(profile);
    for (const name of await readdir(patchesDir)) {
        if (name.endsWith('.patch') && inactive.some((provider) => name.startsWith(`${provider}+`))) {
            await rm(join(patchesDir, name));
        }
    }
}

const directPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (directPath === resolve(fileURLToPath(import.meta.url))) {
    if (process.argv[2] === '--prune-patches') {
        await pruneInactiveProviderPatches(resolve(process.argv[3] ?? 'patches'));
    } else {
        const manifestPath = resolve(process.argv[2] ?? 'package.json');
        const manifest = prepareDockerManifest(
            JSON.parse(await readFile(manifestPath, 'utf8'))
        );
        await writeFile(
            manifestPath,
            `${JSON.stringify(manifest, null, 2)}\n`,
            'utf8'
        );
    }
}
