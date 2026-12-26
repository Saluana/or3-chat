import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
    AbortMultipartUploadCommand, DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand,
    ListMultipartUploadsCommand, ListObjectsV2Command, ListObjectVersionsCommand,
    type S3Client,
} from '@aws-sdk/client-s3';
import { STORAGE_BATCH_LIMIT } from '../../../../server/utils/storage/retention-policy';

// The previous provider caps signed GET/PUT grants at one hour. Double that
// for signing clock skew and in-flight work. The fence must remain in place.
export const LEGACY_GRANT_DRAIN_SECONDS = 2 * 60 * 60;
export const LEGACY_EMPTY_CONFIRM_SECONDS = 15 * 60;

export interface LegacyWorkspaceErasure {
    client: Pick<S3Client, 'send'>;
    bucket: string;
    keyPrefix: string;
    workspaceId: string;
    /** Server-side durable closure times, in Unix seconds. */
    fencedAt: number;
    emptySince?: number;
    /** Recheck the claim, exclusive ownership, fence and original store binding. */
    assertFenced: () => void | boolean | Promise<void | boolean>;
}
export interface LegacyWorkspaceProgress {
    state: 'waiting' | 'pending' | 'complete';
    removed: number;
    /** Clear the saved timestamp on a nonempty result or any failure. */
    emptySince?: number;
}

const now = () => Math.floor(Date.now() / 1000);
const file = /^(?:md5:[a-f0-9]{32}|sha256:[a-f0-9]{64})(?:\.meta\.json)?$/;
function proof(value: unknown): asserts value {
    if (!value) throw new Error('Unverified legacy storage scope');
}

interface Listing {
    CommonPrefixes?: unknown[];
    IsTruncated?: boolean;
    Prefix?: string;
    Name?: string;
    Bucket?: string;
    $metadata: { httpStatusCode?: number };
}

/** Never treat a missing, delimited, or truncated empty page as absence.
 * A deleted continuation anchor may be invalid. Start each bounded pass
 * at the beginning of the shrinking, exclusively fenced prefix. */
function checkPage(page: Listing, bucket: string, prefix: string, keys: (string | undefined)[], exact: boolean) {
    proof(page.$metadata.httpStatusCode === 200 && typeof page.IsTruncated === 'boolean'
        && (!page.IsTruncated || keys.length > 0) && !page.CommonPrefixes?.length
        && keys.length <= STORAGE_BATCH_LIMIT && (page.Prefix === undefined || page.Prefix === prefix)
        && (page.Name === undefined || page.Name === bucket) && (page.Bucket === undefined || page.Bucket === bucket));
    for (const key of keys) proof(exact ? key === prefix : key?.startsWith(prefix) && file.test(key.slice(prefix.length)));
}

function checkedId(id: string | undefined) {
    // The literal string "null" identifies the pre-versioning object.
    // Omitting VersionId would create a delete marker and leave its bytes.
    proof(id && id.trim() === id && !/\s/.test(id) && Buffer.byteLength(id) <= 1024);
    return id;
}

interface TemplateMedia {
    id: string;
    hash: string;
    mime: string;
    sizeBytes: number;
    workspaceId?: string;
}

async function run(input: LegacyWorkspaceErasure, media?: TemplateMedia): Promise<LegacyWorkspaceProgress> {
    const { client, bucket, keyPrefix, workspaceId, fencedAt, emptySince, assertFenced } = input;
    proof(bucket && bucket.trim() === bucket && !/[/?#\\]/.test(bucket)
        && /^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId)
        && workspaceId !== 'or3-generations-v1' && workspaceId !== 'template-media'
        && typeof keyPrefix === 'string' && keyPrefix.length <= 800
        && (!keyPrefix || keyPrefix.endsWith('/') && keyPrefix.slice(0, -1).split('/').every(segment =>
            /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..')));
    async function authorize() {
        const authorized = await assertFenced();
        proof(authorized === undefined || authorized === true);
    }
    const start = now();
    proof(Number.isSafeInteger(fencedAt) && fencedAt > 0 && start >= fencedAt);
    proof(emptySince === undefined || (Number.isSafeInteger(emptySince)
        && emptySince >= fencedAt + LEGACY_GRANT_DRAIN_SECONDS && emptySince <= start));
    await authorize();
    if (start - fencedAt < LEGACY_GRANT_DRAIN_SECONDS) return { state: 'waiting', removed: 0 };
    if (emptySince !== undefined && start - emptySince < LEGACY_EMPTY_CONFIRM_SECONDS) {
        return { state: 'waiting', removed: 0, emptySince };
    }
    if (media) {
        proof(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(media.id)
            && (media.workspaceId === undefined || media.workspaceId === workspaceId)
            && ['image/webp', 'image/gif'].includes(media.mime) && /^[a-f0-9]{64}$/.test(media.hash)
            && Number.isSafeInteger(media.sizeBytes) && media.sizeBytes > 0 && media.sizeBytes <= 1_500_000);
    }
    const scope = { Bucket: bucket, Prefix: keyPrefix + (media ? 'template-media/' + media.id : workspaceId + '/') };
    const request = { abortSignal: AbortSignal.timeout(60_000) };
    async function inspect() {
        const state = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }), request);
        proof(state.$metadata.httpStatusCode === 200 && state.Status === 'Enabled');
        const pending = await client.send(new ListMultipartUploadsCommand({ ...scope, MaxUploads: STORAGE_BATCH_LIMIT }), request);
        const uploads = pending.Uploads ?? [];
        checkPage(pending, bucket, scope.Prefix, uploads.map(u => u.Key), !!media);
        const historical = await client.send(new ListObjectVersionsCommand({ ...scope, MaxKeys: STORAGE_BATCH_LIMIT }), request);
        const versions = [...historical.Versions ?? [], ...historical.DeleteMarkers ?? []];
        checkPage(historical, bucket, scope.Prefix, versions.map(v => v.Key), !!media);
        const current = await client.send(new ListObjectsV2Command({ ...scope, MaxKeys: STORAGE_BATCH_LIMIT }), request);
        const visible = current.Contents ?? [];
        checkPage(current, bucket, scope.Prefix, visible.map(v => v.Key), !!media);
        proof(current.KeyCount === undefined || current.KeyCount === visible.length);
        proof(!visible.length || versions.length > 0);
        const aborts = uploads.map(u => ({ Bucket: bucket, Key: u.Key!, UploadId: checkedId(u.UploadId) }));
        const removals = versions.map(v => ({ Bucket: bucket, Key: v.Key!, VersionId: checkedId(v.VersionId) }));
        proof(new Set(aborts.map(entry => JSON.stringify(entry))).size === aborts.length
            && new Set(removals.map(entry => JSON.stringify(entry))).size === removals.length);
        // Template UUIDs are global and always written by the server. Require
        // an exclusive publication binding and independently verify the
        // digest of every version. Never act on an unknown multipart upload.
        if (media) {
            proof(!aborts.length);
            for (const v of historical.Versions ?? []) {
                proof(v.Size === media.sizeBytes);
                const item = await client.send(new GetObjectCommand({
                    Bucket: bucket, Key: scope.Prefix, VersionId: checkedId(v.VersionId),
                }), request);
                proof(item.Body instanceof Readable);
                try {
                    proof(item.ContentLength === media.sizeBytes && item.ContentType === media.mime
                        && (item.VersionId ?? 'null') === v.VersionId);
                    const hash = createHash('sha256');
                    let length = 0;
                    for await (const chunk of item.Body as AsyncIterable<Uint8Array>) {
                        length += chunk.length;
                        proof(length <= media.sizeBytes);
                        hash.update(chunk);
                    }
                    proof(length === media.sizeBytes && hash.digest('hex') === media.hash);
                } finally {
                    item.Body.destroy();
                }
            }
        }
        return { aborts, removals };
    }

    const page = await inspect();
    let removed = 0;
    // Aborting an upload can race completion. Re-read the version history
    // rather than inferring object absence from a successful abort.
    for (const op of page.aborts) {
        await authorize();
        const reply = await client.send(new AbortMultipartUploadCommand(op), request);
        proof(reply.$metadata.httpStatusCode === 204 || reply.$metadata.httpStatusCode === 200);
        removed++;
    }
    for (const op of page.removals.slice(0, STORAGE_BATCH_LIMIT - removed)) {
        await authorize();
        const reply = await client.send(new DeleteObjectCommand(op), request);
        proof((reply.$metadata.httpStatusCode === 204 || reply.$metadata.httpStatusCode === 200)
            && (reply.VersionId === undefined || reply.VersionId === op.VersionId));
        removed++;
    }
    const after = removed ? await inspect() : page;
    await authorize();
    if (after.aborts.length || after.removals.length) return { state: 'pending', removed };
    if (media) return { state: 'complete', removed };
    if (removed || emptySince === undefined) return { state: 'waiting', removed, emptySince: now() };
    return { state: 'complete', removed: 0, emptySince };
}

/** Called only for an independently journaled, privately owned workspace.
 * Never use a key or a version supplied by a user or synced attachment row. */
export async function eraseLegacyWorkspaceBatch(input: LegacyWorkspaceErasure): Promise<LegacyWorkspaceProgress> {
    try { return await run(input); }
    catch {
        // SDK exceptions may include object names, upload IDs or signatures.
        throw new Error('Legacy storage erasure could not be verified. Keep the workspace fenced.');
    }
}

/** One server-only template upload per call. The caller supplies the
 * canonical publication entry, rechecking exclusivity in assertFenced. */
export async function eraseAccountTemplateBatch(
    input: Omit<LegacyWorkspaceErasure, 'emptySince'> & { media: TemplateMedia },
): Promise<LegacyWorkspaceProgress> {
    try {
        proof(input.media);
        return await run({ ...input, emptySince: undefined }, input.media);
    } catch {
        throw new Error('Template media erasure could not be verified. Keep the workspace fenced.');
    }
}
