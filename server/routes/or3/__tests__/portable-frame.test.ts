import { createApp, toWebHandler } from 'h3';
import { expect, it } from 'vitest';
import { PORTABLE_FRAME_CSP } from '~~/shared/plugins/isolation/containment-policy';
import { PORTABLE_FRAME_DOCUMENT, PORTABLE_FRAME_SCRIPT_HASH } from '~~/shared/plugins/isolation/portable-frame-document';
import { PORTABLE_FRAME_URL } from '~~/shared/plugins/isolation/portable-frame-transport';
import renderer from '../portable-frame.get';

it.each([
    ['/or3/portable-frame', 'no-store'],
    ['/or3/portable-frame?v=', 'no-store'],
    ['/or3/portable-frame?v=previous-deployment', 'no-store'],
    [PORTABLE_FRAME_URL + '&v=other', 'no-store'],
    ['/or3/portable-frame?v=one&v=two', 'no-store'],
    [PORTABLE_FRAME_URL, 'public, max-age=31536000, immutable'],
])('keeps the fixed portable relay and its containment headers at %s', async (path, cache) => {
    const request = toWebHandler(createApp().use(renderer));
    const response = await request(new Request('http://localhost' + path));
    expect(response.headers.get('cache-control')).toBe(cache);
    expect(response.headers.get('content-security-policy')).toBe(PORTABLE_FRAME_CSP);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(PORTABLE_FRAME_DOCUMENT);
});

it('changes the default transport URL whenever the relay changes', () => {
    const url = new URL(PORTABLE_FRAME_URL, 'http://localhost');
    expect(url.pathname).toBe('/or3/portable-frame');
    expect(url.searchParams.get('v')).toContain(PORTABLE_FRAME_SCRIPT_HASH);
});
