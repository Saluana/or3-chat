import { beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createApp, toWebHandler, type H3Event } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import { readWorkspaceHome, readWorkspaceHomeArtwork } from '~~/server/workspaces/chat-home';
import renderer from '~~/server/routes/or3/home-widget-frame.get';
import { containedViewCsp } from '~~/shared/plugins/isolation/contained-view-policy';
import { homeWidgetDocument, homeWidgetScript, widgetRendererDocument } from '../frame';

const { get, read } = vi.hoisted(() => ({ get: vi.fn(), read: vi.fn() }));
vi.mock('~~/server/admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => ({ get }) }));
vi.mock('~~/server/storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: () => ({ id: 'fixture', templateMedia: { read } }),
}));
vi.mock('~~/server/auth/can', () => ({ can: vi.fn() }));
vi.mock('~~/server/utils/storage/is-storage-enabled', () => ({ isStorageEnabled: () => true }));

const event = {} as H3Event;
const session: SessionContext = { authenticated: true, user: { id: 'alice' }, workspace: { id: 'ws', name: 'Workspace' } };
const blocks = Array.from({ length: 9 }, () => ({
    kind: 'generated', title: 'Test', id: crypto.randomUUID(), assetId: crypto.randomUUID(), fields: [],
}));
const layout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks }] }] };
function record() {
    const assets = Object.fromEntries(blocks.map(({ assetId }, index) => [
        assetId, { provider: 'fixture', id: 'design-' + index, mime: 'text/plain' },
    ]));
    return { version: 1, revision: 3, layout, assets };
}
beforeEach(() => {
    get.mockReset().mockResolvedValue(JSON.stringify(record()));
    read.mockReset().mockImplementation(async id => Buffer.from('<p>' + id + '</p>'));
});

it('reads all nine designs concurrently and leaves the direct media route available', async () => {
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    read.mockImplementationOnce(async () => { await slow; return Buffer.from('first'); });
    const pending = readWorkspaceHome(event, session, 'ws');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(9));
    release();
    const home = await pending;
    expect(home.designScope).toEqual({ userId: 'alice', workspaceId: 'ws', revision: 3 });
    expect(Object.keys(home.designs!)).toHaveLength(9);
    expect(home.designs![blocks[0]!.assetId]).toBe('first');
    const media = await readWorkspaceHomeArtwork(event, 'ws', blocks[1]!.assetId);
    expect(media.mime).toBe('text/plain');
    expect(media.bytes.toString()).toEqual(home.designs![blocks[1]!.assetId]);
});

it('skips media for authorization-only reads and mismatched identities', async () => {
    await readWorkspaceHome(event, session, 'ws', { includeDesigns: false });
    await readWorkspaceHome(event, session, 'other');
    await readWorkspaceHome(event, { ...session, authenticated: false }, 'ws');
    expect(read).not.toHaveBeenCalled();
});

it('omits stale providers, non-text assets and individual read failures', async () => {
    const row = record();
    row.assets[blocks[0]!.assetId]!.provider = 'inactive';
    row.assets[blocks[1]!.assetId]!.mime = 'image/png';
    get.mockResolvedValue(JSON.stringify(row));
    read.mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(Buffer.from([0xff]));
    const home = await readWorkspaceHome(event, session, 'ws');
    expect(Object.keys(home.designs!)).toEqual(blocks.slice(4).map(b => b.assetId));
    expect(read).toHaveBeenCalledTimes(7);
});

it('bounds the encoded payload and preserves all blocks for fallback', async () => {
    read.mockResolvedValue(Buffer.alloc(65536, 65));
    const home = await readWorkspaceHome(event, session, 'ws');
    expect(home.layout).toEqual(layout);
    expect(Object.keys(home.designs!)).toHaveLength(7);
    expect(Buffer.byteLength(JSON.stringify(home.designs))).toBeLessThanOrEqual(512 * 1024);
});

it('pins the only inline script and applies the route policy before any srcdoc content', () => {
    const document = widgetRendererDocument();
    const scripts = [...document.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.map(match => match[1])).toEqual([homeWidgetScript]);
    const hash = createHash('sha256').update(scripts[0]![1]!).digest('base64');
    expect(document.match(/script-src '(sha256-[^']+)'/)?.[1]).toBe('sha256-' + hash);
    const policy = containedViewCsp({}, 'sha256-' + hash).split('; ')
        .filter(directive => directive !== "frame-ancestors 'self'" && directive !== 'sandbox allow-scripts')
        .join('; ');
    const meta = '<meta http-equiv="Content-Security-Policy" content="' + policy + '">';
    expect(document.startsWith('<!doctype html><html><head>' + meta)).toBe(true);
    expect(document.replace(meta, '')).toBe(homeWidgetDocument);
});

it.each([
    ['', 'no-store'],
    ['?v=build', 'public, max-age=31536000, immutable'],
])('serves only the hash-pinned, sandboxed renderer at the frame URL%s', async (query, policy) => {
    const request = toWebHandler(createApp().use(renderer));
    const response = await request(new Request('http://localhost/or3/home-widget-frame' + query));
    const hash = createHash('sha256').update(homeWidgetScript).digest('base64');
    expect(response.headers.get('cache-control')).toBe(policy);
    const csp = response.headers.get('content-security-policy');
    expect(csp).toBe(containedViewCsp({}, 'sha256-' + hash));
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain('sandbox allow-scripts');
    expect(await response.text()).toBe(homeWidgetDocument);
    expect(read).not.toHaveBeenCalled();
});
