import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withDeletionReceipts } from '../test/s3-deletion-receipt';
import { qualifyDeletion, validateUploadSignature, type ProbeTransport } from '../test/s3-deletion-probe';

function fail(httpStatusCode: number): never {
    throw Object.assign(new Error('sensitive fixture message'), {
        $metadata: { httpStatusCode }, name: 'sensitive fixture name',
    });
}

type Variant = 'normal' | 'noVersioning' | 'noVersionsList' | 'deniedRead' | 'readableAfterDelete'
    | 'lostCreate' | 'failedPart' | 'abortedCompletes' | 'deniedReplay' | 'multipartUnsupported'
    | 'keepsHistory' | 'staleWrite' | 'foreign' | 'deniedCreate' | 'cleanupFailure' | 'brokenPage';

function fixture(variant: Variant) {
    type Entry = { Key: string; VersionId?: string; value: string };
    const buckets = new Map<string, Entry[]>();
    const enabled = new Set<string>();
    const calls: { op: string; bucket: string; key?: string; version?: string }[] = [];
    const uploads = new Map<string, { Key: string; UploadId: string; body?: string }>();
    let sequence = 0;
    let delayed = false;
    let last: Entry | undefined;
    const transport: ProbeTransport = {
        async signUpload(input) {
            let first = true;
            return async () => {
                if (!first && input.IfNoneMatch) return variant === 'staleWrite' ? 200 : 412;
                if (!first && variant === 'deniedReplay') return 403;
                first = false;
                await transport.send('PutObject', input);
                return 200;
            };
        },
        async send(op, input) {
            const bucket = String(input.Bucket);
            const key = input.Key as string | undefined;
            const version = input.VersionId as string | undefined;
            calls.push({ op, bucket, key, version });
            if (op === 'CreateBucket') {
                if (variant === 'deniedCreate') fail(409);
                buckets.set(bucket, variant === 'foreign' ? [{ Key: 'other', value: 'keep' }] : []);
                return {};
            }
            const items = buckets.get(bucket);
            if (!items) fail(404);
            const index = items.findIndex(item => item.Key === key && (!version || item.VersionId === version));
            const entry = items[index];
            switch (op) {
                case 'ListMultipartUploads': {
                    if (variant === 'multipartUnsupported') fail(501);
                    const active = uploads.get(bucket);
                    return { IsTruncated: false, Uploads: active ? [active] : [] };
                }
                case 'CreateMultipartUpload': {
                    const UploadId = 'synthetic-upload';
                    uploads.set(bucket, { Key: key!, UploadId });
                    if (variant === 'lostCreate') fail(503);
                    return { UploadId };
                }
                case 'UploadPart': {
                    if (variant === 'failedPart') fail(503);
                    const active = uploads.get(bucket);
                    if (!active || input.UploadId !== active.UploadId) fail(404);
                    active.body = String(input.Body);
                    return { ETag: 'fixture-part' };
                }
                case 'AbortMultipartUpload': {
                    const active = uploads.get(bucket);
                    if (!active || input.UploadId !== active.UploadId || key !== active.Key) fail(404);
                    uploads.delete(bucket);
                    return {};
                }
                case 'CompleteMultipartUpload': {
                    if (variant !== 'abortedCompletes' && !uploads.has(bucket)) fail(404);
                    items.push({ Key: key!, value: 'resurrected' });
                    return {};
                }
                case 'PutBucketVersioning':
                    if (variant === 'noVersioning') fail(501);
                    enabled.add(bucket);
                    return {};
                case 'GetBucketVersioning':
                    return { Status: enabled.has(bucket) ? 'Enabled' : undefined };
                case 'HeadBucket':
                    return {};
                case 'DeleteBucket':
                    if (items.length || uploads.has(bucket) || variant === 'cleanupFailure') fail(409);
                    buckets.delete(bucket);
                    return {};
                case 'ListObjectsV2':
                case 'ListObjectVersions': {
                    const versions = op === 'ListObjectVersions';
                    if (versions && variant === 'noVersionsList') fail(501);
                    const start = Number(input.ContinuationToken ?? input.VersionIdMarker ?? 0);
                    const page = items.slice(start, start + 1).map(({ Key, VersionId }) => ({ Key, VersionId }));
                    const next = start + 1 < items.length ? String(start + 1) : undefined;
                    return {
                        IsTruncated: !!next, NextKeyMarker: key ?? 'cursor', NextVersionIdMarker: next,
                        NextContinuationToken: variant === 'brokenPage' ? undefined : next,
                        ...(versions ? { Versions: page } : { Contents: page }),
                    };
                }
                case 'PutObject': {
                    if (input.IfNoneMatch && entry) fail(412);
                    const VersionId = enabled.has(bucket) ? String(++sequence) : undefined;
                    items.unshift({ Key: key!, value: String(input.Body), VersionId });
                    return { VersionId };
                }
                case 'DeleteObject':
                    if (entry && !(version && variant === 'keepsHistory')) {
                        last = entry;
                        items.splice(index, 1);
                    }
                    return {};
                case 'HeadObject':
                case 'GetObject': {
                    if (!entry && variant === 'deniedRead') fail(403);
                    const item = entry ?? (delayed && variant === 'readableAfterDelete' && last?.Key === key ? last : undefined);
                    if (!item) fail(404);
                    return { VersionId: item.VersionId, ContentLength: item.value.length,
                        Body: { transformToByteArray: async () => Buffer.from(item.value), destroy() {} } };
                }
            }
        },
    };
    const run = () => qualifyDeletion(transport, async () => { delayed = true; });
    return { calls, buckets, uploads, transport, run };
}

describe('isolated S3 deletion qualification', () => {
    it('requires independent current and historical deletion checks with a second observation', async () => {
        const { run, buckets, calls } = fixture('normal');
        const report = await run();
        expect(report.success).toBe(true);
        expect(report.productionErasureQualified).toBe(false);
        expect(report.basic.checks.at(-1)).toMatch(/delayed/);
        expect(report.exactVersion.checks.at(-1)).toMatch(/delayed/);
        expect(buckets.size).toBe(0);
        const names = new Set(calls.map(call => call.bucket));
        expect(names.size).toBe(4);
        for (const name of names) expect(name).toMatch(/^or3-delete-[a-f\d]{32}$/);
        expect(calls.filter(call => call.op === 'DeleteObject' && call.bucket === report.exactVersion.bucket)
            .every(call => !!call.version)).toBe(true);
    });

    it.each(['noVersioning', 'noVersionsList', 'staleWrite'] as const)('isolates %s and cleans fixtures', async variant => {
        const { run, buckets } = fixture(variant);
        const report = await run();
        expect(report.basic.verified).toBe(true);
        expect(report.exactVersion.verified).toBe(false);
        expect(report.success).toBe(false);
        expect(JSON.stringify(report)).not.toContain('sensitive');
        expect(buckets.size).toBe(0);
    });

    it.each(['deniedRead', 'readableAfterDelete', 'brokenPage'] as const)('cannot pass basic deletion on %s', async variant => {
        const { run, buckets } = fixture(variant);
        const report = await run();
        expect(report.basic.verified).toBe(false);
        expect(report.success).toBe(false);
        expect(buckets.size).toBe(0);
    });

    it('reports recreation by a still-valid legacy URL independently of deletion', async () => {
        const { run, buckets, calls } = fixture('normal');
        const report = await run();
        expect(report.legacyReplay).toMatchObject({ outcome: 'recreated', verified: true, replayHttpStatus: 200 });
        expect(report.productionErasureQualified).toBe(false);
        expect(report.multipart.verified).toBe(true);
        expect(calls.some(call => call.op === 'CompleteMultipartUpload')).toBe(true);
        expect(buckets.size).toBe(0);
    });

    it('does not mistake a 403 for replay protection', async () => {
        const { run, buckets } = fixture('deniedReplay');
        const report = await run();
        expect(report.legacyReplay).toMatchObject({ outcome: 'inconclusive', verified: false, replayHttpStatus: 403 });
        expect(report.basic.verified).toBe(true);
        expect(report.success).toBe(false);
        expect(buckets.size).toBe(0);
    });

    it.each(['lostCreate', 'failedPart', 'abortedCompletes', 'multipartUnsupported'] as const)(
        'reconciles multipart failures on %s', async variant => {
            const { run, buckets, uploads } = fixture(variant);
            const report = await run();
            expect(report.multipart.verified).toBe(false);
            expect(report.multipart.cleanup).toBe('removed');
            expect(report.success).toBe(false);
            expect(uploads.size).toBe(0);
            expect(buckets.size).toBe(0);
        });

    it('does not accept delete acknowledgments when history remains', async () => {
        const report = await fixture('keepsHistory').run();
        expect(report.exactVersion.verified).toBe(false);
        expect(report.exactVersion.cleanup).toBe('unconfirmed');
    });

    it.each(['foreign', 'deniedCreate'] as const)('refuses cleanup authority on %s', async variant => {
        const { run, calls } = fixture(variant);
        expect((await run()).success).toBe(false);
        expect(calls.some(call => call.op.startsWith('Delete') || call.op.startsWith('Put'))).toBe(false);
    });

    it('distinguishes verified object behavior from bucket cleanup failure', async () => {
        const report = await fixture('cleanupFailure').run();
        expect(report.basic.verified).toBe(true);
        expect(report.basic.cleanupFailure?.httpStatus).toBe(409);
        expect(report.success).toBe(false);
    });
});

describe('signed upload evidence', () => {
    const origin = 'https://fixture.invalid';
    const url = (headers: string) => new URL(origin + '/fixture?X-Amz-SignedHeaders=' + headers);
    it('requires signed checksum and binds the conditional flag to the request', () => {
        const checksum = 'host;x-amz-checksum-sha256';
        const conditional = checksum + ';if-none-match';
        expect(() => validateUploadSignature(url(conditional), origin, true)).not.toThrow();
        expect(() => validateUploadSignature(url(checksum), origin, false)).not.toThrow();
        expect(() => validateUploadSignature(url(checksum), origin, true)).toThrow();
        expect(() => validateUploadSignature(url(conditional), origin, false)).toThrow();
        expect(() => validateUploadSignature(url('host;if-none-match'), origin, true)).toThrow();
        expect(() => validateUploadSignature(url(conditional), 'https://elsewhere.invalid', true)).toThrow();
    });
});

describe('receipt durability', () => {
    const roots: string[] = [];
    afterEach(async () => {
        for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
    });
    async function setup() {
        const root = await mkdtemp(join(tmpdir(), 'or3-receipt-'));
        roots.push(root);
        const base = join(root, 'output', 'hosted-billing');
        const path = join(base, 's3-deletion-protocol.json');
        const read = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        return { root, base, path, read };
    }

    it('records each planned bucket before use, preserves earlier runs and redacts failures', async () => {
        const { root, base, path, read } = await setup();
        const { calls, transport } = fixture('noVersioning');
        const report = await withDeletionReceipts(root, async checkpoint => {
            const result = await qualifyDeletion(transport, async () => {}, async (mode, phase, data) => {
                await checkpoint(mode, phase, data);
                const disk = await read();
                expect(disk).toMatchObject({ state: 'incomplete', success: false });
                expect(disk[mode]).toMatchObject({ phase, bucket: data.bucket });
                if (phase === 'before-create') {
                    expect(calls.some(call => call.bucket === data.bucket)).toBe(false);
                } else {
                    expect(disk[mode]).toMatchObject({ cleanup: 'removed' });
                }
            });
            return { ...result, endpoint: 'https://fixture.invalid' };
        });
        const runDir = join(base, 's3-deletion-' + report.runId);
        const own = join(runDir, 'receipt.json');
        expect((await stat(runDir)).mode & 0o777).toBe(0o700);
        for (const file of [path, own]) expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await readdir(runDir)).toEqual(['receipt.json']);
        const contents = await readFile(own, 'utf8');
        expect(contents).not.toContain('sensitive');
        expect(JSON.parse(contents)).toEqual(await read());
        await expect(withDeletionReceipts(root, async () => {
            expect((await read()).state).toBe('incomplete');
            throw new Error('interrupted');
        })).rejects.toThrow('interrupted');
        expect((await read()).runId).not.toBe(report.runId);
        expect(await readFile(own, 'utf8')).toBe(contents);
    });

    it.each(['before-create', 'after-cleanup'] as const)('halts on a failed %s checkpoint', async phase => {
        const { calls, transport, buckets } = fixture('normal');
        await expect(qualifyDeletion(transport, async () => {}, async (_, step) => {
            if (phase === step) throw new Error('full disk');
        })).rejects.toThrow('full disk');
        expect(buckets.size).toBe(0);
        expect(calls.filter(call => call.op === 'CreateBucket')).toHaveLength(phase === 'before-create' ? 0 : 1);
    });

    it.each(['file', 'directory', 'lock'] as const)('refuses unsafe output before remote work (%s)', async problem => {
        const { root, base, path } = await setup();
        const other = join(root, 'other');
        await writeFile(other, 'do not change');
        if (problem === 'directory') await symlink(root, join(root, 'output'));
        else {
            await mkdir(base, { recursive: true, mode: 0o700 });
            if (problem === 'file') await symlink(other, path);
            else await mkdir(join(base, '.s3-deletion.lock'));
        }
        let started = false;
        await expect(withDeletionReceipts(root, async () => {
            started = true;
            throw new Error('unexpected network');
        })).rejects.toThrow();
        expect(started).toBe(false);
        expect(await readFile(other, 'utf8')).toBe('do not change');
    });
});
