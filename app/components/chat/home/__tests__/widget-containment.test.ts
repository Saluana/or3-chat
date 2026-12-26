import { expect, it } from 'vitest';
import { homeWidgetScript, widgetRendererDocument } from '~~/shared/workspace-chat-home/frame';
import { sha256Bytes } from '~~/shared/runtime-crypto';

// A simulated DOM neither navigates srcdoc nor enforces CSP or sandbox flags.
// Run this probe in browser-mode Vitest. Never add probe code to the renderer.
it.skipIf(/jsdom|happy-dom/i.test(navigator.userAgent))('isolates srcdoc from the host and blocks unpinned scripts and connections', async () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    // Replace the pinned program with a single, separately pinned test probe.
    // No extra source, origin or script permission is granted to the document.
    const probe = `(async () => {
        async function denied(read) {
            try { await read(); return false; } catch (error) { return error.name === 'SecurityError'; }
        }
        parent.postMessage({
            origin: window.origin,
            parentDOM: await denied(() => parent.document),
            cookies: await denied(() => document.cookie),
            local: await denied(() => localStorage),
            session: await denied(() => sessionStorage),
            indexedDB: await denied(() => indexedDB.databases()),
            unpinned: window.unpinned === true,
            connected: await fetch('data:text/plain,blocked').then(() => true, () => false),
        }, '*');
    })();`;
    const hash = async (script: string) => 'sha256-' + btoa(String.fromCharCode(...await sha256Bytes(script)));
    const srcdoc = widgetRendererDocument()
        .replace(await hash(homeWidgetScript), await hash(probe))
        .replace(homeWidgetScript, 'window.unpinned = true;</script><script>' + probe);
    const controller = new AbortController();
    try {
        const result = new Promise<MessageEvent>(resolve => {
            window.addEventListener('message', event => {
                if (event.source === frame.contentWindow) resolve(event);
            }, { signal: controller.signal });
        });
        frame.srcdoc = srcdoc;
        document.body.append(frame);
        const event = await result;
        expect(event.origin).toBe('null');
        expect(event.data).toEqual({
            origin: 'null', parentDOM: true, cookies: true, local: true, session: true,
            indexedDB: true, unpinned: false, connected: false,
        });
    } finally {
        controller.abort();
        frame.remove();
    }
});
