import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { eraseAccountTemplateBatch, eraseLegacyWorkspaceBatch, LEGACY_EMPTY_CONFIRM_SECONDS, LEGACY_GRANT_DRAIN_SECONDS } from '../../../../packages/versioned-storage/runtime/server/account-legacy';

const root = 'host/tenant/user/';
const key = root + 'sha256:' + 'a'.repeat(64);
const bytes = Buffer.from('image');
const media = { id: randomUUID(), workspaceId: 'user', hash: createHash('sha256').update(bytes).digest('hex'), mime: 'image/webp', sizeBytes: bytes.length };
const template = 'host/tenant/template-media/' + media.id;
const now = Math.floor(Date.now() / 1000);
const fencedAt = now - LEGACY_GRANT_DRAIN_SECONDS - 2 * LEGACY_EMPTY_CONFIRM_SECONDS;
type Version = { Key: string; VersionId?: string; marker?: boolean };
type Invocation = { constructor: { name: string }; input: Record<string, string> };

function fixture(versions: Version[] = [], uploads: { Key: string; UploadId: string }[] = []) {
    const mutations: Record<string, string>[] = [];
    const meta = { $metadata: { httpStatusCode: 200 } };
    const behavior = { retained: false, late: false, truncated: false, suspended: false, currentOnly: false, failAfter: false };
    const send = vi.fn(async ({ constructor, input }: Invocation) => {
        expect(input.Bucket).toBe('existing');
        if (input.Prefix) expect([root, template]).toContain(input.Prefix);
        const head = versions.slice(0, 25);
        const page = { ...meta, Prefix: input.Prefix, IsTruncated: false };
        switch (constructor.name) {
            case 'GetBucketVersioningCommand': return { ...meta, Status: behavior.suspended ? 'Suspended' : 'Enabled' };
            case 'ListMultipartUploadsCommand': return { ...page, Uploads: uploads.slice(0, 25) };
            case 'ListObjectVersionsCommand': return {
                ...page, IsTruncated: behavior.truncated || versions.length > 25,
                Versions: head.filter(v => !v.marker).map(v => ({ ...v, Size: bytes.length })),
                DeleteMarkers: head.filter(v => v.marker),
            };
            case 'ListObjectsV2Command': return { ...page, Contents: behavior.currentOnly ? [{ Key: key }] : [] };
            case 'AbortMultipartUploadCommand':
                mutations.push(input);
                uploads.splice(uploads.findIndex(v => v.Key === input.Key && v.UploadId === input.UploadId), 1);
                if (behavior.late) versions.push({ Key: key, VersionId: 'completed' });
                return meta;
            case 'DeleteObjectCommand':
                mutations.push(input);
                if (!behavior.retained) versions.splice(versions.findIndex(v => v.Key === input.Key && v.VersionId === input.VersionId), 1);
                if (behavior.failAfter) throw new Error('sensitive provider URL');
                return { ...meta, VersionId: input.VersionId };
            case 'GetObjectCommand':
                return { ...meta, Body: Readable.from([bytes]), VersionId: input.VersionId, ContentType: media.mime, ContentLength: bytes.length };
            default: throw new Error('Unexpected operation');
        }
    });
    const input = {
        bucket: 'existing', keyPrefix: 'host/tenant/', workspaceId: 'user', fencedAt,
        client: { send } as unknown as S3Client, assertFenced: vi.fn(() => true),
    };
    return { input, behavior, mutations, send };
}
afterEach(() => vi.restoreAllMocks());

it('does not touch S3 until the durable fence has outlasted all old grants', async () => {
    const f = fixture();
    expect(await eraseLegacyWorkspaceBatch({ ...f.input, fencedAt: now })).toEqual({ state: 'waiting', removed: 0 });
    await expect(eraseLegacyWorkspaceBatch({ ...f.input, fencedAt: 0 })).rejects.toThrow('fenced');
    f.input.assertFenced.mockReturnValue(false);
    await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow('fenced');
    expect(f.send).not.toHaveBeenCalled();
});
it('deletes only exact identifiers, including null versions and markers, and requires a later clean scan', async () => {
    const versions = [{ Key: key, VersionId: 'null' }, { Key: key, VersionId: 'opaque/1' },
        { Key: root + 'md5:' + 'b'.repeat(32) + '.meta.json', VersionId: 'null' }, { Key: key, VersionId: 'marker', marker: true }];
    const f = fixture([...versions], [{ Key: key, UploadId: 'unfinished' }]);
    const first = await eraseLegacyWorkspaceBatch(f.input);
    expect(first).toMatchObject({ state: 'waiting', removed: 5, emptySince: expect.any(Number) });
    expect(f.mutations).toEqual([{ Bucket: 'existing', Key: key, UploadId: 'unfinished' },
        ...versions.map(({ Key, VersionId }) => ({ Bucket: 'existing', Key, VersionId }))]);
    expect(await eraseLegacyWorkspaceBatch({ ...f.input, emptySince: first.emptySince })).toEqual({ ...first, removed: 0 });
    expect(await eraseLegacyWorkspaceBatch({ ...f.input, emptySince: now - LEGACY_EMPTY_CONFIRM_SECONDS })).toMatchObject({ state: 'complete' });
});
it('limits mutations, restarts at the shrinking prefix and respects revocation within a batch', async () => {
    const f = fixture(Array.from({ length: 40 }, (_, i) => ({ Key: key, VersionId: String(i) })));
    expect(await eraseLegacyWorkspaceBatch(f.input)).toEqual({ state: 'pending', removed: 25 });
    f.input.assertFenced.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow('fenced');
    expect(f.mutations).toHaveLength(26);
    expect(await eraseLegacyWorkspaceBatch(f.input)).toMatchObject({ state: 'waiting', removed: 14 });
    expect(new Set(f.mutations.map(item => item.VersionId)).size).toBe(40);
});
it.each([
    'host/tenant/user2/sha256:' + 'a'.repeat(64), 'host/tenant/or3-generations-v1/key', key + '/payload', key + '.wrong',
    key + '.meta.json/../other', root + 'md5:' + 'a'.repeat(64), root + 'unknown',
])('refuses a mixed page before mutation when a returned key is outside the protocol (%s)', async other => {
    const f = fixture([{ Key: key, VersionId: 'good' }, { Key: other, VersionId: 'foreign' }]);
    await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow('fenced');
    expect(f.mutations).toEqual([]);
});
it('fails closed on a suspended bucket, empty truncated result, ambiguous identifier, inconsistent view and reserved prefix', async () => {
    for (const behavior of ['suspended', 'truncated', 'currentOnly'] as const) {
        const f = fixture();
        f.behavior[behavior] = true;
        await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow('fenced');
        expect(f.mutations).toEqual([]);
    }
    const f = fixture([{ Key: key }]);
    for (const workspaceId of ['or3-generations-v1', 'template-media', '../unsafe', '']) {
        await expect(eraseLegacyWorkspaceBatch({ ...f.input, workspaceId })).rejects.toThrow();
    }
    expect(f.send).not.toHaveBeenCalled();
    await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow('fenced');
    expect(f.mutations).toEqual([]);
});
it('does not accept contradictory post-deletion listings and treats a racing completion as new work', async () => {
    const f = fixture([], [{ Key: key, UploadId: 'unfinished' }]);
    f.behavior.late = true;
    expect(await eraseLegacyWorkspaceBatch(f.input)).toEqual({ state: 'pending', removed: 1 });
    f.behavior.retained = true;
    expect(await eraseLegacyWorkspaceBatch(f.input)).toMatchObject({ state: 'pending' });
    f.behavior.retained = false;
    expect(await eraseLegacyWorkspaceBatch({ ...f.input, emptySince: now - LEGACY_EMPTY_CONFIRM_SECONDS }))
        .toMatchObject({ state: 'waiting', removed: 1 });
});
it('masks provider errors and rechecks state after a lost acknowledgment', async () => {
    const f = fixture([{ Key: key, VersionId: 'original' }]);
    f.behavior.failAfter = true;
    await expect(eraseLegacyWorkspaceBatch(f.input)).rejects.toThrow(/^Legacy storage erasure could not be verified\. Keep the workspace fenced\.$/);
    expect(await eraseLegacyWorkspaceBatch(f.input)).toMatchObject({ state: 'waiting', removed: 0 });
    expect(f.mutations).toHaveLength(1);
});
it('requires an exact private template binding and matching bytes for every historical version', async () => {
    const f = fixture([{ Key: template, VersionId: 'null' }, { Key: template, VersionId: 'next' }]);
    for (const mismatch of [{ hash: 'a'.repeat(64) }, { workspaceId: 'other' }, { mime: 'image/gif' }, { id: 'unsafe' }, { sizeBytes: 1 }]) {
        await expect(eraseAccountTemplateBatch({ ...f.input, media: { ...media, ...mismatch } })).rejects.toThrow('fenced');
    }
    expect(f.mutations).toEqual([]);
    expect(await eraseAccountTemplateBatch({ ...f.input, media })).toEqual({ state: 'complete', removed: 2 });
    expect(f.mutations.map(op => op.VersionId)).toEqual(['null', 'next']);
});
