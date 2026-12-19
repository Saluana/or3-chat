import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createRouter, toWebHandler } from 'h3';
import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SessionContext, WorkspaceRole } from '~/core/hooks/hook-types';
import { CanonicalStorageContractFixture } from '../../../sync/gateway/testing/canonical-storage-fixture';
import type { CanonicalStorageQueryRequest } from '../../../sync/gateway/types';

const fixtures = vi.hoisted(() => ({
    session: null as SessionContext | null,
    query: vi.fn(),
    workspaces: vi.fn(),
}));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: async () => fixtures.session, getAuthorizationRevision: () => 0 }));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({ listUserWorkspaces: fixtures.workspaces }) }));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ auth: { enabled: true }, storage: { enabled: true } }),
}));
vi.mock('../../../sync/gateway/registry', () => ({
    getActiveSyncGatewayAdapter: () => ({ queryCanonicalStorage: fixtures.query }),
}));
vi.mock('../../../storage/gateway/registry', async () => {
    const { FsStorageGatewayAdapter } = await import('../../../../node_modules/or3-provider-fs/dist/runtime/server/storage/fs-storage-gateway-adapter.js');
    return { getActiveStorageGatewayAdapter: () => new FsStorageGatewayAdapter() };
});

import presignRoute from '../presign-download.post';
import downloadRoute from '../../../../node_modules/or3-provider-fs/dist/runtime/server/api/storage/fs/download.get.js';
import { resolveFsObjectPath, getFsObjectMetadataPath } from '../../../../node_modules/or3-provider-fs/dist/runtime/server/storage/fs-paths.js';

describe('filesystem download HTTP isolation and signed-link lifetime', () => {
    let root: string;
    let request: ReturnType<typeof toWebHandler>;
    let memberships: Map<string, WorkspaceRole>;
    let canonical: Map<string, CanonicalStorageContractFixture>;
    const content = 'disposable-workspace-a-file';
    const hash = `sha256:${createHash('sha256').update(content).digest('hex')}`;

    function select(userId: string, workspaceId: string) {
        fixtures.session = {
            authenticated: true, provider: 'fixture', providerUserId: userId,
            user: { id: userId }, workspace: { id: workspaceId },
            role: memberships.get(`${userId}:${workspaceId}`),
        } as SessionContext;
    }

    async function presign(workspaceId = 'ws-a', overrides: Record<string, unknown> = {}) {
        return request(new Request('http://fixture.test/presign', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace_id: workspaceId, hash, ...overrides }),
        }));
    }

    async function issue() {
        select('alice', 'ws-a');
        const response = await presign();
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        return await response.json() as { url: string; expiresAt: number };
    }

    async function download(url: string) {
        return request(new Request(new URL(url, 'http://fixture.test')));
    }

    beforeEach(async () => {
        vi.stubGlobal('useRuntimeConfig', () => ({ storage: { enabled: true } }));
        root = await mkdtemp('/tmp/or3-download-isolation-');
        vi.stubEnv('OR3_STORAGE_FS_ROOT', root);
        vi.stubEnv('OR3_STORAGE_FS_TOKEN_SECRET', 'disposable-fixture-signing-key-0123456789');
        vi.stubEnv('OR3_STORAGE_FS_URL_TTL_SECONDS', '60');
        memberships = new Map([
            ['alice:ws-a', 'owner'], ['alice:ws-b', 'editor'],
            ['bob:ws-a', 'editor'], ['bob:ws-b', 'owner'],
        ]);
        fixtures.workspaces.mockReset().mockImplementation(async (userId: string) => Array.from(memberships.entries())
            .filter(([key]) => key.startsWith(`${userId}:`))
            .map(([key, role]) => ({ id: key.slice(userId.length + 1), name: 'Synthetic', role })));
        canonical = new Map(['ws-a', 'ws-b'].map((workspaceId) => [workspaceId, new CanonicalStorageContractFixture({ workspaceId })]));
        const objectPath = resolveFsObjectPath(root, 'ws-a', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, content);
        await writeFile(getFsObjectMetadataPath(objectPath), '{}');
        canonical.get('ws-a')!.records.push({
            kind: 'metadata', hash, storageId: `ws-a:${hash}`, sizeBytes: content.length,
            mimeType: 'image/png', fileKind: 'image', updatedAt: 1,
        });
        fixtures.query.mockReset().mockImplementation((_event, query: CanonicalStorageQueryRequest) => canonical.get(query.scope.workspaceId)!.query(query));
        const router = createRouter();
        router.post('/presign', presignRoute);
        router.get('/api/storage/fs/download', downloadRoute);
        request = toWebHandler(createApp().use(router));
        select('alice', 'ws-a');
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        await rm(root, { recursive: true, force: true });
    });

    it('serves an authorized owner and ignores forged provider object selection', async () => {
        const response = await presign('ws-a', { storage_id: 'ws-b:forged', mime_type: 'text/html' });
        expect(response.status).toBe(200);
        const body = await response.json();
        const file = await download(body.url);
        expect(file.status).toBe(200);
        expect(await file.text()).toBe(content);
        expect(file.headers.get('cache-control')).toContain('no-store');
        expect(file.headers.get('content-type')).toBe('image/png');
    });

    it('denies foreign workspace signing before querying its canonical metadata', async () => {
        select('bob', 'ws-b');
        const response = await presign('ws-a');
        expect(response.status).toBe(403);
        expect(fixtures.query).not.toHaveBeenCalled();
    });

    it('does not redirect filesystem scope through a foreign canonical storage identifier', async () => {
        const originRecord = canonical.get('ws-a')!.records.find(record => record.kind === 'metadata');
        if (!originRecord || originRecord.kind !== 'metadata') throw new Error('Missing synthetic origin metadata');
        canonical.get('ws-b')!.records.push({ ...originRecord, storageId: `ws-a:${hash}` });
        select('bob', 'ws-b');
        const missing = await presign('ws-b');
        expect(missing.status).toBe(404);
        const objectPath = resolveFsObjectPath(root, 'ws-b', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, content);
        await writeFile(getFsObjectMetadataPath(objectPath), '{}');
        const scoped = await presign('ws-b');
        expect(scoped.status).toBe(200);
        const body = await scoped.json();
        expect(body.storageId).toBe(`ws-b:${hash}`);
        await rm(resolveFsObjectPath(root, 'ws-a', hash));
        const response = await download(body.url);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(content);
    });

    it('rejects a foreign S3 object key before any provider I/O, while a scoped key reaches object verification', async () => {
        const { S3StorageGatewayAdapter } = await import('../../../../node_modules/or3-provider-s3/dist/runtime/server/storage/s3-storage-gateway-adapter.js');
        const { buildS3ObjectKey, buildS3MarkerKey } = await import('../../../../node_modules/or3-provider-s3/dist/runtime/server/storage/s3-keys.js');
        const key = (workspaceId: string) => buildS3ObjectKey({ keyPrefix: 'synthetic-prefix/', workspaceId, hash });
        let pending = 0;
        let overlap = false;
        const send = vi.fn(async (command: unknown) => {
            // Keep each HEAD pending for one microtask, without relying on wall-clock timing.
            if (++pending === 2) overlap = true;
            await Promise.resolve();
            pending--;
            if (command instanceof HeadObjectCommand && command.input.Key === key('ws-b')) {
                throw Object.assign(new Error('missing blob'), { $metadata: { httpStatusCode: 404 } });
            }
            throw new Error('synthetic marker verification failure; no network');
        });
        const adapter = new S3StorageGatewayAdapter({ region: 'synthetic-region', bucket: 'synthetic-bucket',
            accessKeyId: 'synthetic-key', secretAccessKey: 'synthetic-secret', endpoint: 'https://synthetic.invalid',
            forcePathStyle: true, keyPrefix: 'synthetic-prefix/', urlTtlSeconds: 60, requireChecksum: true }, { client: { send } });
        const requestFor = (storageId: string) => toWebHandler(createApp().use(event => adapter.presignDownload(event,
            { workspaceId: 'ws-b', hash, storageId, mimeType: 'text/plain' })))(new Request('http://synthetic.test/provider'));
        const foreign = await requestFor(key('ws-a'));
        expect(foreign.status).toBe(400);
        expect(send).not.toHaveBeenCalled();
        const scoped = await requestFor(key('ws-b'));
        expect(scoped.status).toBe(502); // The marker failure takes precedence over the missing blob.
        expect(send).toHaveBeenCalledTimes(2);
        expect(overlap).toBe(true);
        for (const [command] of send.mock.calls) expect(command).toBeInstanceOf(HeadObjectCommand);
        for (const Key of [buildS3MarkerKey(key('ws-b')), key('ws-b')]) {
            expect(send).toHaveBeenCalledWith(expect.objectContaining({ input: { Bucket: 'synthetic-bucket', Key } }));
        }
    });

    it('presigns legacy downloads without reading the object even when verification is requested', async () => {
        const { S3StorageGatewayAdapter } = await import('../../../../node_modules/or3-provider-s3/dist/runtime/server/storage/s3-storage-gateway-adapter.js');
        const cfg = { region: 'test', bucket: 'test', keyPrefix: '', accessKeyId: 'fixture', secretAccessKey: 'fixture',
            forcePathStyle: true, urlTtlSeconds: 900, requireChecksum: true };
        const client = new S3Client({ region: 'test', credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
        const send = vi.spyOn(client, 'send').mockResolvedValue({ ContentLength: 1024 ** 3, ETag: 'legacy' } as never);
        try {
            const adapter = new S3StorageGatewayAdapter(cfg, { client });
            const result = await adapter.presignDownload({} as never, { workspaceId: 'ws',
                hash: 'md5:5d41402abc4b2a76b9719d911017c592', verifyContent: true });
            expect(new URL(result.url).searchParams.has('X-Amz-Signature')).toBe(true);
            expect(result.verifiedContent).toBeUndefined();
            expect(send.mock.calls.some(args => args[0] instanceof GetObjectCommand)).toBe(false);
        } finally { client.destroy(); }
    });

    it('makes another workspace hash and a deleted metadata row indistinguishable', async () => {
        select('bob', 'ws-b');
        const foreign = await presign('ws-b');
        canonical.get('ws-a')!.records.length = 0;
        select('alice', 'ws-a');
        const deleted = await presign();
        expect(foreign.status).toBe(404);
        expect(deleted.status).toBe(404);
        expect((await foreign.json()).statusMessage).toBe((await deleted.json()).statusMessage);
    });

    it.each([
        ['another user in the same workspace', 'bob', 'ws-a', false],
        ['the owner after workspace switching', 'alice', 'ws-b', false],
        ['a removed member', 'alice', 'ws-a', true],
    ])('refuses an already-issued link for %s', async (_case, user, workspace, removed) => {
        const { url } = await issue();
        if (removed) memberships.delete('alice:ws-a');
        select(user as string, workspace as string);
        const response = await download(url);
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain(content);
    });

    it('preserves authorized viewer downloads after a role downgrade', async () => {
        const { url } = await issue();
        memberships.set('alice:ws-a', 'viewer');
        select('alice', 'ws-a');
        const response = await download(url);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(content);
    });

    it('enforces the issued link expiry and rejects tampering', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { url, expiresAt } = await issue();
        const valid = await download(url);
        expect(valid.status).toBe(200);
        await valid.text();
        const tampered = await download(`${url}x`);
        expect(tampered.status).toBe(403);
        vi.setSystemTime(expiresAt + 1_000);
        const expired = await download(url);
        expect(expired.status).toBe(403);
        expect(await expired.text()).not.toContain(content);
    });
});
