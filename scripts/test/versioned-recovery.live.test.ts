/** Explicit paid-network qualification. Only the credentials/endpoint are
 * read. Every run creates its own versioned bucket and private SQLite files. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, it } from 'vitest';
import {
    CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, GetObjectCommand,
    HeadBucketCommand, HeadObjectCommand, ListObjectVersionsCommand,
    PutBucketVersioningCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { fixture, interruption, payload, spec } from '../../server/utils/storage/__tests__/recovery-fixture';
import { versionedStorageScopeId } from '../../server/utils/storage/versioned-runtime-config';
import { createVersionedReclaimBatch } from '../../server/utils/storage/versioned-recovery';

const envPath = process.env.OR3_GENERATION_TEST_ENV;
const enabled = process.env.RUN_LIVE_TESTS === '1' && Boolean(envPath);

async function status(operation: Promise<unknown>) {
    try { await operation; return 200; }
    catch (error) { return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode; }
}

it.runIf(enabled)('retires exactly one version through the host, fences the old URL and completes the same claim after restart', async () => {
    if (!envPath || !isAbsolute(envPath)) throw new Error('Set OR3_GENERATION_TEST_ENV to an absolute private test environment file.');
    const env = parseEnv(await readFile(envPath, 'utf8'));
    const endpoint = env.OR3_STORAGE_S3_ENDPOINT;
    const accessKeyId = env.OR3_STORAGE_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.OR3_STORAGE_S3_SECRET_ACCESS_KEY;
    if (!endpoint?.startsWith('https://') || !accessKeyId || !secretAccessKey) throw new Error('Private S3 test configuration missing.');
    const bucket = 'or3-host-recovery-' + randomUUID().replaceAll('-', '');
    const namespaceId = randomUUID();
    const controlKey = 'control-' + randomUUID();
    const output = resolve('output/versioned-recovery');
    await mkdir(output, { recursive: true });
    const receipt = resolve(output, bucket + '.json');
    const report = { bucket, created: false, verified: false, removed: false };
    await writeFile(receipt, JSON.stringify(report), { flag: 'wx', mode: 0o600 });
    const client = new S3Client({
        endpoint, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true, maxAttempts: 1,
        region: env.OR3_STORAGE_S3_REGION || 'us-east-1',
        requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
    const store = new S3GenerationStore({ bucket, client, namespaceId, enabled: true, cleanupEnabled: true });
    const key = store.storageId(spec);
    const expected = new Set([controlKey, key, key + '.ready.json', key + '.published.json']);
    const probe = new RegExp('^or3-generations-v1/' + namespaceId + '/protocol-[0-9a-f-]{36}[.]json$');
    client.middlewareStack.add((next, context) => async args => {
        const input = args.input as { Bucket?: string; Key?: string };
        if (input.Bucket !== bucket) throw new Error('Unexpected fixture scope');
        if (context.commandName === 'PutObjectCommand' && input.Key && probe.test(input.Key)) expected.add(input.Key);
        return next(args);
    }, { step: 'initialize', name: 'trackFixtureScope' });

    async function cleanup() {
        const list = () => client.send(new ListObjectVersionsCommand({ Bucket: bucket, MaxKeys: 50 }));
        const objects = await list();
        const entries = [...(objects.Versions ?? []), ...(objects.DeleteMarkers ?? [])];
        if (objects.IsTruncated !== false || entries.some(o => !o.Key || !expected.has(o.Key) || !o.VersionId || o.VersionId === 'null')) {
            throw new Error('Unexpected fixture identity');
        }
        for (const { Key, VersionId } of entries) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key, VersionId }));
        const remaining = await list();
        expect(remaining.IsTruncated).toBe(false);
        expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);
        await client.send(new DeleteBucketCommand({ Bucket: bucket }));
        expect(await status(client.send(new HeadBucketCommand({ Bucket: bucket })))).toBe(404);
        report.removed = true;
    }

    let step = 'SQLite setup';
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
        f = await fixture(store, versionedStorageScopeId({ endpoint, bucket, keyPrefix: '' }));
        step = 'fresh bucket creation';
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        report.created = true;
        await writeFile(receipt, JSON.stringify(report));
        step = 'enable versioning';
        await client.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
        const control = await client.send(new PutObjectCommand({ Bucket: bucket, Key: controlKey, Body: 'keep', IfNoneMatch: '*' }));
        expect(Boolean(control.VersionId && control.VersionId !== 'null')).toBe(true);
        step = 'conditional upload';
        await f.reserve();
        const ready = await store.allocate(spec);
        await f.coordinator.markGenerationUploadReady({ ...f.key, ...ready });
        const signed = await store.presignUpload(spec, 300);
        const upload = () => fetch(signed.url, { method: 'PUT', body: payload, headers: signed.headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
        expect((await upload()).ok).toBe(true);
        const published = await store.verifyPublication(spec);
        await f.coordinator.publishGenerationUpload({ ...f.key, ...published });
        step = 'reject wrong claim and unguarded dispatch';
        await expect(store.removeGeneration(spec, randomUUID(), f.coordinator)).rejects.toThrow('claim');
        await expect(createVersionedReclaimBatch({ ...f.deps, coordinator: f.source })(f.input, f.source)).rejects.toThrow('journal');
        const original = () => status(client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, VersionId: published.versionId })));
        expect(await original()).toBe(200);
        step = 'interrupted removal and retained charge';
        await interruption(f, async () => {
            step = 'verify exact version removal and stale URL rejection';
            expect(await original()).toBe(404);
            expect((await upload()).status).toBe(412);
            step = 'restart and acknowledge the persisted claim';
        });
        step = 'verify permanent fence and unchanged control';
        expect((await upload()).status).toBe(412);
        expect(await original()).toBe(404);
        const kept = await client.send(new GetObjectCommand({ Bucket: bucket, Key: controlKey }));
        expect(kept.VersionId).toBe(control.VersionId);
        expect(await kept.Body?.transformToString()).toBe('keep');
        report.verified = true;
    } catch (error) {
        // Never surface AWS request objects, signatures or provider messages.
        const code = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        throw new Error('Disposable host test failed during ' + step + ' (' + (code ?? 'verification') + '), fixture ' + bucket);
    } finally {
        try {
            if (report.created) await cleanup();
        } catch {
            throw new Error('Verify disposable fixture cleanup for ' + bucket);
        } finally {
            client.destroy();
            await f?.dispose();
            await writeFile(receipt, JSON.stringify(report) + '\n');
        }
    }
}, 180_000);
