import { join, resolve } from 'node:path';
import { CANDIDATE_PACKAGE_FILENAME, verifyCandidateDirectory } from '../../../packages/plugin-sdk/src/candidate';
import { loadPackageDescriptors, toEffectiveAuthority } from '../../../server/utils/plugins/setup/load-descriptors';
import { signReleaseMetadataForTest } from '../../../server/utils/plugins/acquisition/release-verify';
import { computeAuthorityHash } from '../../../shared/plugins/authority/effective-authority';

// SDK development snapshots only. Never publish these in the public Shop fixture.
export async function writingDeskReleases(root: string, signing: { keyId: string; privateKeyBase64: string }, publishedAt: string) {
    const releases = [];
    for (const name of ['or3-prompt-workbench', 'or3-document-utilities']) {
        const source = resolve('official-plugins', name);
        const outputDirectory = join(root, name);
        // The Shop runner uses Nuxt aliases. Bundle in a clean Bun process so the
        // SDK resolves as the installed peer and its source input guard stays on.
        const stage = Bun.spawn([process.execPath, '--no-install', '-e', `
            import { createV2Candidate } from './packages/plugin-sdk/src/candidate.ts';
            await createV2Candidate(process.argv[1], { development: true, outputDirectory: process.argv[2] });
        `, source, outputDirectory], { stdout: 'inherit', stderr: 'inherit' });
        if (await stage.exited !== 0) throw new Error('Cannot assemble ' + name);
        const packagePath = join(outputDirectory, CANDIDATE_PACKAGE_FILENAME);
        const { receipt } = await verifyCandidateDirectory(outputDirectory);
        const { pluginId, version, archiveSha256, packageTreeSha256, manifestSha256, authoritySha256, sourceSha256, profile } = receipt;
        const manifest = await Bun.file(join(source, 'or3.manifest.json')).json();
        const { policy, setup } = await loadPackageDescriptors({ extensionsBaseDir: source, packagePath: source });
        if (!policy || !setup) throw new Error('Missing portable package descriptors for ' + name);
        const authority = toEffectiveAuthority({ manifest, policy, setup });
        if (await computeAuthorityHash(authority) !== authoritySha256) throw new Error('Candidate authority mismatch for ' + name);
        const document = await signReleaseMetadataForTest({ ...signing, document: {
            schemaVersion: 1, publisherNamespace: 'or3', releaseId: 'rel_' + pluginId + '_' + version,
            pluginId, version, archiveSha256, packageTreeSha256, manifestSha256, authoritySha256, sourceSha256, profile,
            authority, engines: manifest.engines, features: receipt.requiredHostFeatures, requestedGrants: manifest.requestedGrants,
            reviewId: 'rev_1', license: manifest.license, publishedAt,
        } });
        releases.push({ document, bytes: await Bun.file(packagePath).bytes() });
    }
    return releases;
}
