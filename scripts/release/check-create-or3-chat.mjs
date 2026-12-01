#!/usr/bin/env node
import { checkRegistryVersion, requireExactVersion } from './first-party-registry.mjs';
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const requireLocks = process.argv.includes('--require-locks');
const verifyRegistry = process.argv.includes('--registry');
async function readJson(path) {
    return JSON.parse(await readFile(resolve(root, path), 'utf8'));
}

const creatorDir = 'packages/create-or3-chat';
const templateDir = `${creatorDir}/dist/template`;
const rootManifest = await readJson('package.json');
const creatorManifest = await readJson(`${creatorDir}/package.json`);
const templateManifest = await readJson(`${templateDir}/package.json`);
const templateRelease = await readJson(`${templateDir}/or3-release.json`);
const qualifiedFirstPartyVersions = await readJson(`${creatorDir}/first-party-versions.json`);

if (
    rootManifest.version !== templateManifest.version
) {
    throw new Error(
        `Release versions differ: OR3=${rootManifest.version}, template=${templateManifest.version}.`
    );
}

if (
    templateRelease.or3Version !== rootManifest.version ||
    templateRelease.creatorVersion !== creatorManifest.version ||
    !/^[0-9a-f]{40}$/i.test(templateRelease.sourceRevision ?? '')
) {
    throw new Error(
        'Template release metadata must contain the matching OR3/creator version and a full source commit SHA.'
    );
}

const releaseTag = process.env.GITHUB_REF_NAME;
if (
    releaseTag?.startsWith('v') &&
    releaseTag !== `v${rootManifest.version}`
) {
    throw new Error(
        `Release tag ${releaseTag} does not match package version v${rootManifest.version}.`
    );
}

const registryDependencies = Object.entries(qualifiedFirstPartyVersions);
for (const [name, version] of registryDependencies) {
    requireExactVersion(name, version);
    if (
        name in templateManifest.dependencies &&
        templateManifest.dependencies[name] !== version
    ) {
        throw new Error(
            `Template dependency ${name} is ${templateManifest.dependencies[name]}, expected ${version}.`
        );
    }
}

for (const [section, entries] of Object.entries({
    dependencies: templateManifest.dependencies ?? {},
    devDependencies: templateManifest.devDependencies ?? {},
    optionalDependencies: templateManifest.optionalDependencies ?? {},
    peerDependencies: templateManifest.peerDependencies ?? {},
})) {
    for (const [name, version] of Object.entries(entries)) {
        if (typeof version !== 'string') {
            throw new Error(
                `${section} entry ${name} has a non-string version.`
            );
        }
        if (
            version.startsWith('file:') &&
            !(
                section === 'dependencies' &&
                name === '@or3/plugin-sdk' &&
                version === 'file:./packages/plugin-sdk'
            )
        ) {
            throw new Error(
                `${section} entry ${name} points outside the generated project: ${version}`
            );
        }
    }
}

if (requireLocks) {
    await access(
        resolve(root, templateDir, 'package-lock.json')
    );
    await access(resolve(root, templateDir, 'bun.lock'));
}

if (verifyRegistry) {
    for (const [name, version] of registryDependencies) {
        await checkRegistryVersion(name, version);
    }
}

console.log(
    `create-or3-chat ${creatorManifest.version} (${templateRelease.sourceRevision}) is version-aligned with ${registryDependencies.length} exact first-party registry dependencies.`
);
