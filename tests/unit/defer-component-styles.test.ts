import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('keeps blocking CSS and explicit priorities while deferring component CSS in place', async () => {
    vi.stubGlobal('defineNitroPlugin', (plugin: unknown) => plugin);
    const { deferComponentStyles } = await import('../../server/plugins/defer-component-styles');
    const startup = '<link rel="stylesheet" href="/_nuxt/startup.abc.css">';
    const math = '<link rel="stylesheet" href="/_nuxt/stream-markdown.abc.css">';
    expect(deferComponentStyles(math)).toBe(math);
    const theme = '<link rel="stylesheet" href="/_nuxt/themes/light.css">';
    const style = '<link rel="stylesheet" href="/_nuxt/chat-shell.abc.css" crossorigin>';
    const high = '<link rel="modulepreload" href="/entry.js" fetchpriority="high">';
    const head = deferComponentStyles(startup + style + theme + high + '<link rel="modulepreload" href="/other.js">');
    expect(head).toBe(startup + style.slice(0, -1) +
        ` media="print" data-or3-deferred onload="this.removeAttribute('media')" onerror="this.removeAttribute('media')">` +
        '<noscript>' + style + '</noscript>' + theme + high + '<link rel="modulepreload" fetchpriority="low" href="/other.js">');
});

it('activates loaded CSS immediately and waits for remaining loads, errors or timeout', async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const { default: plugin } = await import('../../app/plugins/00-deferred-styles.client');
    vi.useFakeTimers();
    const links = Array.from({ length: 4 }, () => {
        const link = document.createElement('link');
        link.media = 'print';
        return link;
    });
    const sheet = {};
    Object.defineProperty(links[0], 'sheet', { value: sheet });
    vi.stubGlobal('document', { querySelectorAll: () => links, styleSheets: [sheet] });
    const done = vi.fn();
    const pending = (plugin as unknown as { setup(): Promise<void> }).setup().then(done);
    expect(links[0]?.hasAttribute('media')).toBe(false);
    links[1]?.dispatchEvent(new Event('load'));
    links[2]?.dispatchEvent(new Event('error'));
    await vi.advanceTimersByTimeAsync(3999);
    expect(links.map(link => link.hasAttribute('media'))).toEqual([false, false, false, true]);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(links[3]?.hasAttribute('media')).toBe(false);
});
