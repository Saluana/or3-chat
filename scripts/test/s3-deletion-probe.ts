import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Operation =
    | 'CreateBucket' | 'DeleteBucket' | 'HeadBucket'
    | 'PutBucketVersioning' | 'GetBucketVersioning'
    | 'ListObjectsV2' | 'ListObjectVersions' | 'ListMultipartUploads'
    | 'CreateMultipartUpload' | 'UploadPart' | 'AbortMultipartUpload' | 'CompleteMultipartUpload'
    | 'PutObject' | 'GetObject' | 'HeadObject' | 'DeleteObject';

type ObjectEntry = { Key?: string; VersionId?: string };
type Reply = ObjectEntry & {
    Status?: string;
    ETag?: string;
    UploadId?: string;
    Uploads?: { Key?: string; UploadId?: string }[];
    ContentLength?: number;
    Body?: { transformToByteArray(): Promise<Uint8Array>; destroy(): void };
    Contents?: ObjectEntry[];
    Versions?: ObjectEntry[];
    DeleteMarkers?: ObjectEntry[];
    IsTruncated?: boolean;
    NextContinuationToken?: string;
    NextKeyMarker?: string;
    NextVersionIdMarker?: string;
};

export interface ProbeTransport {
    send(operation: Operation, input: Record<string, unknown>): Promise<Reply>;
    // Sign while the upload is still legitimate. Replay after retirement.
    signUpload(input: {
        Bucket: string; Key: string; Body: string; ChecksumSHA256: string; IfNoneMatch?: '*';
    }): Promise<() => Promise<number>>;
}

const hash = (body: string | Uint8Array) => createHash('sha256').update(body).digest('base64');

function status(error: unknown): number | undefined {
    const code = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
    return Number.isInteger(code) ? code : undefined;
}

function check(ok: unknown): asserts ok {
    if (!ok) throw new Error('Unexpected S3 protocol response');
}

async function expectStatus(call: Promise<Reply>, expected: number) {
    try {
        (await call).Body?.destroy();
    } catch (error) {
        if (status(error) === expected) return;
        throw error;
    }
    throw new Error('Unexpected S3 success');
}

function version(reply: ObjectEntry) {
    check(reply.VersionId && reply.VersionId !== 'null');
    return reply.VersionId;
}

type ProbeResult = {
    bucket: string;
    checks: string[];
    outcome?: 'recreated' | 'rejected' | 'inconclusive';
    replayHttpStatus?: number;
    verified: boolean;
    cleanup: 'unconfirmed' | 'removed';
    failure?: { step: string; httpStatus?: number };
    cleanupFailure?: { step: string; httpStatus?: number };
};

type Mode = 'basic' | 'exactVersion' | 'legacyReplay' | 'multipart';

export type Checkpoint = (mode: Mode, phase: 'before-create' | 'after-cleanup',
    fixture: Pick<ProbeResult, 'bucket'> | ProbeResult) => Promise<void>;

export function validateUploadSignature(url: URL, expectedOrigin: string, conditional: boolean) {
    const signed = new Set(url.searchParams.get('X-Amz-SignedHeaders')?.split(';'));
    check(url.origin === expectedOrigin && signed.has('x-amz-checksum-sha256') &&
        signed.has('if-none-match') === conditional);
}

async function probe(transport: ProbeTransport, mode: Mode, bucket: string, wait: () => Promise<void>) {
    const versioned = mode === 'exactVersion';
    const result: ProbeResult = { bucket, checks: [], verified: false, cleanup: 'unconfirmed' };
    const key = randomUUID() + '/payload';
    const control = randomUUID() + '/control';
    const payload = randomUUID();
    const retired = 'retired-' + randomUUID();
    const attempted = new Set<string>();
    const receipts = new Set<string>();
    const upload = { attempted: false };
    let uploadId: string | undefined;
    if (mode === 'legacyReplay') result.outcome = 'inconclusive';
    let created = false;
    let step = 'create isolated bucket';
    const send = (op: Operation, input: Record<string, unknown> = {}) =>
        transport.send(op, { ...input, Bucket: bucket });

    // Require an explicit final page. An empty or partial response is not evidence.
    async function list(versions = false) {
        const entries: ObjectEntry[] = [];
        let cursor: Record<string, unknown> = {};
        for (let page = 0; page < 10; page++) {
            const res = await send(versions ? 'ListObjectVersions' : 'ListObjectsV2',
                { MaxKeys: 1, ...cursor });
            entries.push(...(versions
                ? [...(res.Versions ?? []), ...(res.DeleteMarkers ?? [])]
                : res.Contents ?? []));
            if (res.IsTruncated === false) return entries;
            check(res.IsTruncated === true);
            if (versions) {
                check(res.NextKeyMarker && res.NextVersionIdMarker);
                cursor = { KeyMarker: res.NextKeyMarker, VersionIdMarker: res.NextVersionIdMarker };
            } else {
                check(res.NextContinuationToken);
                cursor = { ContinuationToken: res.NextContinuationToken };
            }
        }
        throw new Error('Listing did not terminate');
    }

    async function put(Key: string, Body: string) {
        attempted.add(Key);
        const reply = await send('PutObject', {
            Key, Body, ...(versioned ? { ChecksumSHA256: hash(Body) } : {}),
        });
        if (!versioned) {
            check(!reply.VersionId || reply.VersionId === 'null');
            return;
        }
        const id = version(reply);
        receipts.add(id);
        return id;
    }

    async function verify(Key: string, body: string, expected?: string, latest = false) {
        const input = { Key, ...(!latest && expected ? { VersionId: expected } : {}) };
        const head = await send('HeadObject', input);
        check(head.ContentLength === Buffer.byteLength(body));
        if (expected) check(version(head) === expected);
        const read = await send('GetObject', input);
        try {
            if (expected) check(version(read) === expected);
            check(read.Body && hash(await read.Body.transformToByteArray()) === hash(body));
        } finally {
            read.Body?.destroy();
        }
    }

    async function absent(VersionId?: string) {
        const target = { Key: key, ...(VersionId ? { VersionId } : {}) };
        await expectStatus(send('HeadObject', target), 404);
        await expectStatus(send('GetObject', target), 404);
    }

    async function onlyControl() {
        await absent();
        const after = await list();
        check(after.length === 1 && after[0]?.Key === control);
        await verify(control, payload);
    }

    async function legacyReplay() {
        step = 'create control and use unconditional presigned upload';
        await put(control, payload);
        const signed = await transport.signUpload({ Bucket: bucket, Key: key, Body: payload,
            ChecksumSHA256: hash(payload) });
        attempted.add(key);
        check(await signed() === 200);
        await verify(key, payload);
        result.checks.push(step);
        step = 'delete and confirm absence before replay';
        await send('DeleteObject', { Key: key });
        await onlyControl();
        result.checks.push(step);
        step = 'reuse the same unconditional signed PUT after deletion';
        result.replayHttpStatus = await signed();
        if (result.replayHttpStatus === 200) {
            await verify(key, payload);
            result.outcome = 'recreated';
            result.checks.push('previously deleted bytes returned through the old upload URL');
            step = 'remove recreated payload';
            await send('DeleteObject', { Key: key });
        } else {
            // Authentication, expiry and network errors cannot establish a fence.
            check(result.replayHttpStatus === 412);
            result.outcome = 'rejected';
        }
        await wait();
        step = 'confirm final absence and independent control after replay';
        await onlyControl();
        result.checks.push(step);
    }

    async function pendingUploads() {
        // This fresh fixture should never contain more than one upload.
        const res = await send('ListMultipartUploads', { MaxUploads: 10 });
        check(res.IsTruncated === false);
        const uploads = res.Uploads ?? [];
        check(uploads.length <= 1 && uploads.every(upload => upload.Key === key && upload.UploadId &&
            (!uploadId || upload.UploadId === uploadId)));
        return uploads;
    }

    async function multipart() {
        step = 'verify multipart inventory and create control';
        check((await pendingUploads()).length === 0);
        await put(control, payload);
        step = 'initiate multipart upload and verify a pending part';
        upload.attempted = true;
        uploadId = (await send('CreateMultipartUpload', { Key: key })).UploadId;
        check(uploadId);
        const target = { Key: key, UploadId: uploadId };
        const { ETag } = await send('UploadPart', { ...target, PartNumber: 1, Body: payload });
        check(ETag && (await pendingUploads()).length === 1);
        result.checks.push(step);
        step = 'abort and confirm multipart upload no longer listed';
        await send('AbortMultipartUpload', target);
        check((await pendingUploads()).length === 0);
        result.checks.push(step);
        step = 'reject completion after abort and preserve control';
        attempted.add(key);
        await expectStatus(send('CompleteMultipartUpload', {
            ...target, MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] },
        }), 404);
        await wait();
        check((await pendingUploads()).length === 0);
        await onlyControl();
        result.checks.push(step);
        upload.attempted = false;
    }

    async function abortOutstanding() {
        // A timeout may lose the create response. Reconcile the single known
        // random target. Never issue abort against another key or upload.
        const id = uploadId ?? (await pendingUploads())[0]?.UploadId;
        if (id) {
            try { await send('AbortMultipartUpload', { Key: key, UploadId: id }); }
            catch (error) { if (status(error) !== 404) throw error; }
        }
        check((await pendingUploads()).length === 0);
    }

    try {
        await send('CreateBucket');
        created = true;
        step = 'verify empty fixture';
        check((await list()).length === 0);
        if (mode === 'legacyReplay') {
            await legacyReplay();
        } else if (mode === 'multipart') {
            await multipart();
        } else if (!versioned) {
            step = 'write and hash two independent keys';
            await put(key, payload);
            await put(control, payload);
            await verify(key, payload);
            await verify(control, payload);
            const before = await list();
            check(before.length === 2 && [key, control].every(k => before.some(item => item.Key === k)));
            result.checks.push(step);
            step = 'delete current object';
            await send('DeleteObject', { Key: key });
            result.checks.push(step);
            for (const when of ['immediate', 'delayed']) {
                if (when === 'delayed') await wait();
                step = when + ' HEAD and GET 404, LIST excludes payload, independent copy intact';
                await onlyControl();
                result.checks.push(step);
            }
        } else {
            step = 'enable and confirm bucket versioning';
            await send('PutBucketVersioning', { VersioningConfiguration: { Status: 'Enabled' } });
            check((await send('GetBucketVersioning')).Status === 'Enabled');
            result.checks.push(step);
            step = 'write checksum-bound immutable version and reject conditional overwrite';
            const signed = await transport.signUpload({ Bucket: bucket, Key: key, Body: payload,
                ChecksumSHA256: hash(payload), IfNoneMatch: '*' });
            attempted.add(key);
            check(await signed() === 200);
            const original = version(await send('HeadObject', { Key: key }));
            receipts.add(original);
            await expectStatus(send('PutObject', { Key: key, Body: retired,
                ChecksumSHA256: hash(retired), IfNoneMatch: '*' }), 412);
            await verify(key, payload, original, true);
            result.checks.push(step);
            step = 'verify two listed versions and original readable under retirement object';
            const tombstone = await put(key, retired);
            check(tombstone && tombstone !== original);
            const before = await list(true);
            check(before.length === 2 && [original, tombstone].every(id =>
                before.some(item => item.Key === key && item.VersionId === id)));
            await verify(key, payload, original);
            await verify(key, retired, tombstone, true);
            result.checks.push(step);
            step = 'delete exact historical version';
            await send('DeleteObject', { Key: key, VersionId: original });
            result.checks.push(step);
            for (const when of ['immediate', 'delayed']) {
                if (when === 'delayed') {
                    step = 'reject stale presigned upload';
                    check(await signed() === 412);
                    result.checks.push(step);
                    await wait();
                }
                step = when + ' historical HEAD and GET 404, version listing and retirement object intact';
                await absent(original);
                const after = await list(true);
                check(after.length === 1 && after[0]?.Key === key && after[0].VersionId === tombstone);
                await verify(key, retired, tombstone, true);
                result.checks.push(step);
            }
        }
        result.verified = true;
    } catch (error) {
        result.failure = { step, httpStatus: status(error) };
    }

    // Never sweep a bucket. Only our random attempted keys, and only exact
    // versions in versioned mode. A failed create conveys no cleanup authority.
    if (created) {
        try {
            if (upload.attempted) {
                try { await abortOutstanding(); }
                catch (error) {
                    result.cleanupFailure = { step: 'abort outstanding fixture upload', httpStatus: status(error) };
                }
            }
            step = 'remove test objects';
            if (versioned && attempted.size) {
                let entries: ObjectEntry[] | undefined;
                try { entries = await list(true); } catch { /* Fall back to acknowledged versions. */ }
                if (entries) {
                    check(entries.every(item => item.Key === key && item.VersionId));
                    for (const item of entries) await send('DeleteObject', { Key: key, VersionId: item.VersionId });
                } else {
                    for (const id of receipts) await send('DeleteObject', { Key: key, VersionId: id });
                }
            } else {
                for (const item of attempted) await send('DeleteObject', { Key: item });
            }
            if (result.cleanupFailure) return result;
            step = 'verify empty and delete fixture bucket';
            check((await list()).length === 0);
            await send('DeleteBucket');
            step = 'confirm fixture bucket is absent';
            await expectStatus(send('HeadBucket'), 404);
            result.cleanup = 'removed';
        } catch (error) {
            result.cleanupFailure = { step, httpStatus: status(error) };
        }
    }
    return result;
}

export const recheckDelayMs = 3_000;

export async function qualifyDeletion(
    transport: ProbeTransport, wait = () => delay(recheckDelayMs), checkpoint?: Checkpoint,
) {
    async function run(mode: Mode) {
        const bucket = 'or3-delete-' + randomUUID().replaceAll('-', '');
        // Neither checkpoint can interrupt remote cleanup. A failed write
        // prevents creation of this or any subsequent fixture.
        await checkpoint?.(mode, 'before-create', { bucket });
        const result = await probe(transport, mode, bucket, wait);
        await checkpoint?.(mode, 'after-cleanup', result);
        return result;
    }
    const basic = await run('basic');
    const exactVersion = await run('exactVersion');
    const legacyReplay = await run('legacyReplay');
    const multipart = await run('multipart');
    return {
        basic, exactVersion, legacyReplay, multipart, recheckDelayMs,
        // Completing an experiment can reveal unsafe legacy behavior.
        success: [basic, exactVersion, legacyReplay, multipart].every(result =>
            result.verified && result.cleanup === 'removed'),
        productionErasureQualified: false,
        unverified: ['concurrent multipart completion and other writers', 'replication and retention locks',
            'provider media and backup expiry', 'application references and coordination'],
    };
}
