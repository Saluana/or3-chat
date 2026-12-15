// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { sourceAddress, widgetSource } from '../../../shared/workspace-chat-home/source';
import { fetchWidgetRows, widgetRows } from '../widget-source';
import { fetch } from 'undici';

vi.mock('undici', async load => ({ ...await load<typeof import('undici')>(), fetch: vi.fn() }));
const feed = { format: 'feed', url: 'https://example.org/rss?city=Victoria' } as const;
describe('public widget sources', () => {
    it.each(['http://example.org/', 'https://user:password@example.org/', 'https://example.org:8443/',
        'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://localhost/',
        'https://host.local/', 'https://example.org/?token=private', 'https://example.org/?city={{city}}',
        'https://example.org/#fragment', 'file:///etc/hosts'])('rejects %s before fetching', async url => {
        await expect(fetchWidgetRows({ ...feed, url })).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('projects RSS and Atom into bounded text and public links', () => {
        expect(widgetRows(feed, '<rss><channel><item><title><![CDATA[One & two]]></title><link>javascript:void(0)</link></item></channel></rss>'))
            .toEqual([{ title: 'One & two' }]);
        expect(widgetRows(feed, '<feed><entry><title>Read</title><link href="https://example.org/story"/></entry></feed>'))
            .toEqual([{ title: 'Read', link: 'https://example.org/story' }]);
        expect(() => widgetRows(feed, '<!DOCTYPE rss><rss/>')).toThrow();
        expect(() => widgetRows(feed, '<rss>'.repeat(50))).toThrow();
    });
    it('projects a JSON list, scalar values and nested fields without inherited properties', () => {
        const source = widgetSource.parse({ ...feed, format: 'json', itemsPath: 'data.items', titlePath: 'item.name',
            detailPath: 'value', linkPath: 'url', limit: 1 });
        const text = JSON.stringify({ data: { items: [{ item: { name: 'A' }, value: 0, url: 'https://localhost/' },
            { item: { name: 'B' } }] } });
        expect(widgetRows(source, text)).toEqual([{ title: 'A', detail: '0' }]);
        expect(widgetRows({ ...source, titlePath: 'constructor.name' }, text)).toEqual([]);
        expect(widgetRows({ format: 'json', url: feed.url, titlePath: 'rate' }, '{"rate":0}')).toEqual([{ title: '0' }]);
    });
    it('bounds the upstream body and disables redirects, cookies and custom headers', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(new Response('x'.repeat(524289)) as unknown as Awaited<ReturnType<typeof fetch>>);
        await expect(fetchWidgetRows(feed)).rejects.toThrow('Unreadable source');
        expect(fetch).toHaveBeenCalledWith(feed.url, expect.objectContaining({
            redirect: 'error', credentials: 'omit', dispatcher: expect.anything(), headers: { accept: expect.any(String) },
        }));
        expect(widgetSource.safeParse({ ...feed, headers: { cookie: 'abc' } }).success).toBe(false);
    });
});

it('keeps ordinary query terms and removes article fragments without loosening source restrictions', () => {
    const url = 'https://example.org/news?author=Jill&keyword=music';
    expect(widgetSource.safeParse({ ...feed, url }).success).toBe(true);
    expect(widgetSource.safeParse({ ...feed, url: url + '#story' }).success).toBe(false);
    expect(widgetRows(feed, '<rss><item><title>Story</title><link>https://example.org/article#intro</link></item></rss>'))
        .toEqual([{ title: 'Story', link: 'https://example.org/article' }]);
    for (const key of ['apiKey', 'apikey', 'access_token', 'X-Amz-Signature', 'auth', 'clientSecret', 'refreshtoken', 'privatekey', '%74oken']) {
        expect(widgetSource.safeParse({ ...feed, url: url + '&' + key + '=abc' }).success).toBe(false);
    }
});

it('projects only requested live values, preserving missing entries, zero and false', async () => {
    const { widgetPayload } = await import('../widget-source');
    const source = widgetSource.parse({ ...feed, format: 'json', limit: 2, bindings: [
        { path: 'btc.usd' }, { path: 'meta.on', repeat: 'items' }, { path: 'name', repeat: 'items' },
    ] });
    expect(widgetPayload(source, JSON.stringify({ btc: { usd: 0, other: 'private' },
        items: [{ name: 'test', meta: { on: false } }, { name: {} }, { name: 'ignored' }] })))
        .toEqual({ rows: [], values: { ':btc.usd': [0], 'items:meta.on': [false, null], 'items:name': ['test', null] } });
    expect(widgetPayload({ ...feed, bindings: [{ repeat: '$', path: 'title' }] },
        '<rss><item><title>Today</title></item></rss>')).toEqual({ rows: [], values: { '$:title': ['Today'] } });
    expect(widgetSource.safeParse({ ...source, bindings: [{ path: '__proto__.x' }] }).success).toBe(false);
});

it('resolves only declared parameter choices and rejects unsafe refresh and host settings', () => {
    const parameter = { key: 'city', label: 'City', options: ['Paris', 'New York'] };
    const source = widgetSource.parse({ ...feed, parameter, refreshMinutes: 1 });
    expect(sourceAddress(source, 1)).toBe('https://example.org/rss?city=New+York');
    expect(sourceAddress(source, 2)).toBeUndefined();
    expect(sourceAddress({ url: 'https://example.org/id/1/', parameter: { ...parameter, key: '$last' } }, 1))
        .toBe('https://example.org/id/New%20York/');
    for (const changes of [{ refreshMinutes: 0 }, { refreshMinutes: 1441 }, { imageHost: 'localhost' },
        { imageHost: '127.0.0.1' }, { parameter: { ...parameter, key: 'token' } },
        { parameter: { ...parameter, options: ['a', '../private'] } }]) {
        expect(widgetSource.safeParse({ ...feed, ...changes }).success).toBe(false);
    }
});

it('brokers only declared image hosts and bounded raster images', async () => {
    const source = widgetSource.parse({ format: 'json', url: 'https://example.org/api', imageHost: 'cdn.example.org',
        bindings: [{ path: 'photo', image: true }, { path: 'link', link: true }] });
    const mock = vi.mocked(fetch);
    const queue = (r: Response) => mock.mockResolvedValueOnce(r as unknown as Awaited<ReturnType<typeof fetch>>);
    const api = (photo = 'https://cdn.example.org/photo.png') => queue(Response.json({ photo, link: 'javascript:bad()' }));
    mock.mockReset();
    api('https://other.example.org/photo.png');
    const result = await fetchWidgetRows(source);
    expect(result.values?.['@image:photo']).toEqual([null]);
    expect(result.values?.[':link']).toEqual([null]);
    expect(mock).toHaveBeenCalledTimes(1);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const large = Buffer.from(png);
    large.writeUInt32BE(10000, 16);
    for (const data of [png, Buffer.from('<svg/>'), large, Buffer.alloc(262145)]) {
        api();
        queue(new Response(new Uint8Array(data), { headers: { 'content-type': 'image/png' } }));
        const values = (await fetchWidgetRows(source)).values;
        expect(values?.['@image:photo']).toEqual([data === png ? 'data:image/png;base64,' + png.toString('base64') : null]);
        expect(mock).toHaveBeenLastCalledWith('https://cdn.example.org/photo.png', expect.objectContaining({
            redirect: 'error', credentials: 'omit', dispatcher: expect.anything(),
        }));
    }
});

it('classifies public source failures without exposing response text', async () => {
    for (const [status, reason] of [[403, 'private'], [429, 'busy'], [200, 'format']] as const) {
        vi.mocked(fetch).mockResolvedValueOnce(new Response('private provider text', { status }) as unknown as Awaited<ReturnType<typeof fetch>>);
        await expect(fetchWidgetRows({ ...feed, format: 'json' })).rejects.toMatchObject({ reason, message: 'Unreadable source' });
    }
});
