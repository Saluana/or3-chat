import { describe, expect, it, vi, afterEach } from 'vitest';
import { boundedBytes, buildRequest, mediaType, requestMedia, routerBase, videoUrl } from '../provider';
import { images } from './fixtures';
import { videos } from './fixtures';

const poll = routerBase + '/videos/job-1';
const content = poll + '/content?index=0';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
const mp4 = new TextEncoder().encode('\0\0\0\x10ftypisom\0\0\0\0\0\0\0\x09moovx\0\0\0\x09mdatx');
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe('media provider boundary', () => {
    it('decodes large images and reports malformed responses', async () => {
        const encoded = png + 'AAAA'.repeat(700000);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ data: [{ b64_json: encoded }] }))
            .mockResolvedValueOnce(Response.json({ data: [{ b64_json: '%%%' }] })));
        const read = () => requestMedia('key', routerBase, signal, { kind: 'image', body: {} });
        expect((await read()).bytes?.length).toBe(encoded.length * 3 / 4);
        await expect(read()).rejects.toThrow('malformed');
    });

    it.each([
        new Response(mp4.slice(0, 12)), new Response(mp4.slice(0, -1)), new Response(mp4.slice(0, 25)),
        new Response('<html>bad gateway</html>'), new Response(mp4, { status: 206 }),
        new Response(mp4, { headers: { 'content-range': 'bytes 0-33/1024' } }),
    ])('treats incomplete content as a retryable download failure', async response => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ status: 'completed' })).mockResolvedValueOnce(response));
        await expect(requestMedia('key', routerBase, signal, { poll })).rejects.toMatchObject({ status: 502 });
    });

    it('uses only the submitted job when URLs are relative, missing or mismatched', async () => {
        expect(videoUrl('/api/v1/videos/job-1', routerBase)).toBe(poll);
        expect(videoUrl('/api/v1/videos/job-1/content', routerBase, true)).toBe(poll + '/content');
        expect(() => videoUrl('//example.com/api/v1/videos/job-1', routerBase)).toThrow();
        const send = vi.fn().mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(new Response(mp4))
            .mockResolvedValueOnce(Response.json({ status: 'completed', unsigned_urls: [content.replace('job-1', 'job-2')] }));
        vi.stubGlobal('fetch', send);
        expect(await requestMedia('key', routerBase, signal, { poll })).toEqual({ bytes: mp4 });
        expect(send.mock.calls[1]![0]).toBe(content);
        await expect(requestMedia('key', routerBase, signal, { poll })).rejects.toThrow('different video job');
        expect(send).toHaveBeenCalledTimes(3);
    });
    it('only accepts verified inline references', () => {
        const args = { prompt: 'snow', references: ['latest:image'] };
        const good = 'data:image/png;base64,' + png;
        expect(buildRequest(images, args, { 'latest:image': good }).input_references).toEqual([
            { type: 'image_url', image_url: { url: good } },
        ]);
        for (const value of ['https://example.com/p.png', 'data:image/jpeg;base64,' + png, 'data:image/png;base64,Zm9v'])
            expect(() => buildRequest(images, args, { 'latest:image': value })).toThrow();
        expect(() => buildRequest(videos, { prompt: 'sun', videoReference: 'latest:video' },
            { 'latest:video': good })).toThrow();
    });

    it('decodes only the image data, never fetching response URLs', async () => {
        const send = vi.fn(async () => Response.json({ data: [{ b64_json: png, url: 'https://example.com' }] }));
        vi.stubGlobal('fetch', send);
        const r = await requestMedia('test', routerBase, signal, { kind: 'image', body: { prompt: 'snow' } });
        expect(mediaType('image', r.bytes!)).toBe('image/png');
        expect(send).toHaveBeenCalledOnce();
    });

    it('submits once, polls and downloads the authenticated clip', async () => {
        const send = vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending', polling_url: poll }))
            .mockResolvedValueOnce(Response.json({ status: 'in_progress' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed', unsigned_urls: [content] }))
            .mockResolvedValueOnce(new Response(mp4));
        vi.stubGlobal('fetch', send);
        expect(await requestMedia('test', routerBase, signal, { kind: 'video', body: {} })).toEqual({ poll });
        expect(await requestMedia('test', routerBase, signal, { poll })).toEqual({ poll });
        expect(await requestMedia('test', routerBase, signal, { poll })).toEqual({ bytes: mp4 });
        expect(send.mock.calls.map(([url, init]) => [url, init.method, init.redirect])).toEqual([
            [routerBase + '/videos', 'POST', 'error'], [poll, 'GET', 'error'], [poll, 'GET', 'error'], [content, 'GET', 'error'],
        ]);
    });

    it.each(['failed', 'expired', 'cancelled'])('stops on %s', async status => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status })));
        await expect(requestMedia('test', routerBase, signal, { poll })).rejects.toThrow(status);
    });

    it.each([poll + '?redirect=1', poll + '/content', poll.replace('openrouter.ai', 'openrouter.ai.example.com'),
        poll.replace('https:', 'http:'), poll.replace('openrouter.ai', 'foo@openrouter.ai'), routerBase + '/models'])(
        'rejects inappropriate polling URL %s', url => expect(() => videoUrl(url, routerBase)).toThrow());

    it('bounds response reads without relying on a declared length', async () => {
        await expect(boundedBytes(new Response(mp4), 8)).rejects.toThrow('limit');
    });
});
