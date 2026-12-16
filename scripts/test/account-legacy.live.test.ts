/** Explicit paid test. Never use the configured bucket, prefix or account records. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { it } from 'vitest';
import {
    AbortMultipartUploadCommand, CreateBucketCommand, CreateMultipartUploadCommand, DeleteBucketCommand,
    DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand,
    ListObjectsV2Command, ListObjectVersionsCommand, PutBucketVersioningCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { readGenerationTestConnection } from './versioned-browser-bucket';
import {
    eraseAccountTemplateBatch, eraseLegacyWorkspaceBatch, LEGACY_EMPTY_CONFIRM_SECONDS, LEGACY_GRANT_DRAIN_SECONDS,
} from '../../packages/versioned-storage/runtime/server/account-legacy';

function check(ok: unknown): asserts ok {
    if (!ok) throw new Error('Account fixture assertion failed');
}
async function absent(request: Promise<unknown>) {
    try { await request; }
    catch (error) { return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404; }
    return false;
}

const enabled = process.env.RUN_LIVE_TESTS === '1' && Boolean(process.env.OR3_GENERATION_TEST_ENV);
it.runIf(enabled)('erases pre-versioning files, overwrites, sidecars, marker and pending multipart in a single private test bucket', async () => {
    const connection = await readGenerationTestConnection(process.env.OR3_GENERATION_TEST_ENV);
    const bucket = 'or3-legacy-' + randomUUID().replaceAll('-', '');
    const keyPrefix = 'test-' + randomUUID() + '/';
    const workspaceId = randomUUID();
    const root = keyPrefix + workspaceId + '/';
    const key = root + 'md5:' + 'a'.repeat(32);
    const sidecar = key + '.meta.json';
    const other = root + 'sha256:' + 'b'.repeat(64);
    const control = keyPrefix + workspaceId + '2/md5:' + 'a'.repeat(32);
    const held = keyPrefix + 'or3-generations-v1/' + randomUUID() + '/reserved.json';
    const templateBody = Buffer.from('GIF89aSyntheticHeader');
    const media = { id: randomUUID(), mime: 'image/gif', workspaceId, sizeBytes: templateBody.length,
        hash: createHash('sha256').update(templateBody).digest('hex') };
    const template = keyPrefix + 'template-media/' + media.id;
    const known = new Set([key, sidecar, other, control, held, template]);
    const output = resolve('output/account-legacy');
    await mkdir(output, { recursive: true, mode: 0o700 });
    const path = resolve(output, bucket + '.json');
    const report = { bucket, created: false, verified: false, removed: false, stage: 'initialization',
        enabled: false, nullVersions: 0, unidentified: 0, versions: 0, checkedGrants: false, checkedScope: false, checkedTemplate: false };
    const save = (initial = false) => writeFile(path, JSON.stringify(report, null, 2) + '\n',
        { flag: initial ? 'wx' : 'w', mode: 0o600 });
    await save(true);
    const client = new S3Client({
        ...connection, forcePathStyle: true, maxAttempts: 1,
        requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
        requestHandler: { connectionTimeout: 10_000, socketTimeout: 20_000 },
    });
    client.middlewareStack.add(next => async args => {
        const input = args.input as { Bucket?: string; Key?: string };
        check(input.Bucket === bucket && (input.Key === undefined || known.has(input.Key)));
        return next(args);
    }, { step: 'initialize', name: 'requireLegacyFixture' });
    const scope = { Bucket: bucket };
    const put = (Key: string, Body: string) => client.send(new PutObjectCommand({ ...scope, Key, Body }));
    async function list() {
        const history = await client.send(new ListObjectVersionsCommand({ ...scope, MaxKeys: 50 }));
        const versions = [...history.Versions ?? [], ...history.DeleteMarkers ?? []];
        check(history.IsTruncated === false && versions.every(v => v.Key && known.has(v.Key)));
        return versions;
    }
    async function cleanup() {
        const uploads = await client.send(new ListMultipartUploadsCommand({ ...scope, MaxUploads: 50 }));
        check(uploads.IsTruncated === false);
        for (const { Key, UploadId } of uploads.Uploads ?? []) {
            check(Key === other && UploadId);
            await client.send(new AbortMultipartUploadCommand({ ...scope, Key, UploadId }));
        }
        if (report.enabled) {
            for (const { Key, VersionId } of await list()) {
                check(Key && VersionId);
                await client.send(new DeleteObjectCommand({ ...scope, Key, VersionId }));
            }
            check(!(await list()).length);
        }
        const current = await client.send(new ListObjectsV2Command({ ...scope, MaxKeys: 50 }));
        check(current.IsTruncated === false);
        for (const { Key } of current.Contents ?? []) {
            check(Key && known.has(Key));
            await client.send(new DeleteObjectCommand({ ...scope, Key, ...(report.enabled && { VersionId: 'null' }) }));
        }
        await client.send(new DeleteBucketCommand(scope));
        check(await absent(client.send(new HeadBucketCommand(scope))));
        report.removed = true;
    }
    try {
        report.stage = 'fresh bucket';
        check(await absent(client.send(new HeadBucketCommand(scope))));
        await client.send(new CreateBucketCommand(scope));
        report.created = true;
        await save();
        report.stage = 'before versioning';
        for (const Key of [key, sidecar]) {
            const old = await put(Key, 'legacy');
            check(!old.VersionId || old.VersionId === 'null');
        }
        const writeTemplate = () => client.send(new PutObjectCommand({
            ...scope, Key: template, ContentType: media.mime, Body: templateBody,
        }));
        await writeTemplate();
        report.stage = 'enable versioning and inspect migration';
        await client.send(new PutBucketVersioningCommand({ ...scope, VersioningConfiguration: { Status: 'Enabled' } }));
        report.enabled = true;
        const legacy = await list();
        report.nullVersions = legacy.filter(v => v.VersionId === 'null').length;
        report.unidentified = legacy.filter(v => !v.VersionId).length;
        report.versions = legacy.length;
        await save();
        check(legacy.length === 3 && !report.unidentified);
        report.stage = 'mixed object versions';
        const current = await put(key, 'overwrite');
        check(current.VersionId && current.VersionId !== 'null');
        const mediaWrite = await writeTemplate();
        check(mediaWrite.VersionId && mediaWrite.VersionId !== 'null');
        await put(other, 'metadata-less upload');
        await client.send(new DeleteObjectCommand({ ...scope, Key: other }));
        const controlWrite = await put(control, 'unrelated');
        const heldWrite = await put(held, 'permanent');
        const multipart = await client.send(new CreateMultipartUploadCommand({ ...scope, Key: other }));
        check(multipart.UploadId);
        const now = Math.floor(Date.now() / 1000);
        const input = { client, bucket, keyPrefix, workspaceId, fencedAt: now, assertFenced: () => true };
        report.stage = 'grant drain';
        check((await eraseLegacyWorkspaceBatch(input)).state === 'waiting');
        check((await client.send(new HeadObjectCommand({ ...scope, Key: key }))).VersionId === current.VersionId);
        report.checkedGrants = true;
        // Only fixture timestamps advance. The SDK clock and signatures stay real.
        input.fencedAt -= LEGACY_GRANT_DRAIN_SECONDS + LEGACY_EMPTY_CONFIRM_SECONDS + 5;
        report.stage = 'scoped batch';
        const first = await eraseLegacyWorkspaceBatch(input);
        check(first.state === 'waiting' && first.emptySince && first.removed >= 6);
        report.stage = 'delayed clean rescan';
        const second = await eraseLegacyWorkspaceBatch({ ...input, emptySince: now - LEGACY_EMPTY_CONFIRM_SECONDS });
        check(second.state === 'complete');
        report.stage = 'private template versions';
        const templates = await eraseAccountTemplateBatch({ ...input, media });
        check(templates.state === 'complete' && templates.removed === 2);
        check(await absent(client.send(new HeadObjectCommand({ ...scope, Key: template, VersionId: mediaWrite.VersionId }))));
        report.checkedTemplate = true;
        report.stage = 'historical reads and controls';
        for (const { Key, VersionId } of [...legacy, { Key: key, VersionId: current.VersionId }]) {
            check(await absent(client.send(new HeadObjectCommand({ ...scope, Key, VersionId }))));
        }
        check((await list()).length === 2);
        for (const [Key, version, expected] of [[control, controlWrite.VersionId, 'unrelated'], [held, heldWrite.VersionId, 'permanent']] as const) {
            const read = await client.send(new GetObjectCommand({ ...scope, Key }));
            check(version && read.VersionId === version && await read.Body?.transformToString() === expected);
        }
        report.checkedScope = true;
        report.verified = true;
        report.stage = 'verified';
    } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        throw new Error('Account legacy test failed during ' + report.stage + ' (' + (status ?? 'verification') + '). See ' + bucket + '.json');
    } finally {
        try { if (report.created) await cleanup(); }
        catch { throw new Error('Reconcile disposable bucket ' + bucket + ' after ' + report.stage); }
        finally { client.destroy(); await save(); }
    }
}, 180_000);
