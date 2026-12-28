import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, toWebHandler } from 'h3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { maxSharedFileBytes } from '~~/shared/files/share';
import share from '../share.post';
import download from '../../shared-file.post';

const fixture = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), query: vi.fn() }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../../utils/storage/is-storage-enabled', () => ({ isStorageEnabled: () => true }));
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: () => ({ authenticated: true, user: { id: 'author' }, workspace: { id: 'main' }, role: 'editor' }),
    getAuthorizationRevision: () => 1,
}));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({ listUserWorkspaces: fixture.list }) }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({ queryCanonicalStorage: fixture.query }) }));
vi.mock('../../../storage/gateway/registry', () => ({ getActiveStorageGatewayAdapter: () => ({ readChatAttachment: fixture.read }) }));

const app = toWebHandler(createApp().use('/share', share).use('/download', download));
const origin = 'http://localhost';
const hash = 'sha256:' + createHash('sha256').update('hello').digest('hex');
const item = { kind: 'metadata', storageId: 'original', hash, name: 'hello.txt', sizeBytes: 5 };
const editor = [{ id: 'main', name: 'Main', role: 'editor' }];
const create = (owner = 'author', workspace = 'main') => app(new Request(origin + '/share', {
    method: 'POST', headers: { origin, host: 'localhost', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation', 'x-or3-account-id': owner },
    body: JSON.stringify({ hash, workspace, action: 'create' }),
}));
let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'or3-share-http-'));
    vi.stubEnv('OR3_ADMIN_DATA_DIR', dir);
    vi.resetAllMocks();
    fixture.list.mockResolvedValue(editor);
    fixture.query.mockResolvedValue({ items: [item], hasMore: false });
    fixture.read.mockImplementation(async () => new Response('hello'));
});
afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
});

it('requires the issuing account and current workspace write access before reading bytes', async () => {
    expect((await create('someone-else')).status).toBe(401);
    expect((await create('author', 'other')).status).toBe(403);
    fixture.list.mockResolvedValue([{ id: 'main', role: 'viewer' }]);
    expect((await create()).status).toBe(403);
    expect(fixture.read).not.toHaveBeenCalled();
});

it('refuses oversized, changed and deleted originals and rechecks membership after reading', async () => {
    fixture.query.mockResolvedValueOnce({ items: [{ ...item, sizeBytes: maxSharedFileBytes + 1 }] });
    expect((await create()).status).toBe(413);
    expect(fixture.read).not.toHaveBeenCalled();
    fixture.read.mockResolvedValueOnce(new Response('world'));
    expect((await create()).status).toBe(409);
    fixture.query.mockResolvedValueOnce({ items: [item] }).mockResolvedValueOnce({ items: [] });
    expect((await create()).status).toBe(404);
    fixture.list.mockResolvedValueOnce(editor).mockResolvedValueOnce([]);
    expect((await create()).status).toBe(403);
});

it('does not deliver a shared copy after the issuer loses access', async () => {
    const response = await create();
    expect(response.status).toBe(200);
    const { link } = await response.json() as { link: { token: string } };
    fixture.list.mockResolvedValue([]);
    const result = await app(new Request(origin + '/download', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: link.token }),
    }));
    expect(result.status).toBe(404);
    expect(fixture.list).toHaveBeenLastCalledWith('author', 'main');
});
