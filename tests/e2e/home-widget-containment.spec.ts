import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { homeWidgetScript, widgetRendererDocument } from '../../shared/workspace-chat-home/frame';

// jsdom cannot navigate srcdoc or enforce sandbox and CSP. Give the host a
// real, non-opaque origin without starting Nuxt or making a network request.
test.beforeEach(async ({ page }) => {
    const host = 'https://home.test/';
    await page.route('**/*', route => {
        if (route.request().url() !== host) return route.abort();
        return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><iframe sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>',
        });
    });
    await page.goto(host);
});

test('the pinned Home widget renderer accepts a private port and renders saved progress', async ({ page }) => {
    await page.locator('iframe').evaluate((frame: HTMLIFrameElement, srcdoc) => {
        frame.onload = () => {
            const { port1, port2 } = new MessageChannel();
            frame.contentWindow!.postMessage('widget', '*', [port2]);
            port1.postMessage({
                html: '<button data-check="done">Task</button>',
                fields: [], state: { done: true },
            });
        };
        frame.srcdoc = srcdoc;
    }, widgetRendererDocument());
    const task = page.frameLocator('iframe').getByRole('button', { name: /Task/ });
    await expect(task).toBeVisible();
    await expect(task).toHaveAttribute('aria-pressed', 'true');
});

test('isolates Home widget srcdoc from the host and blocks unpinned scripts and connections', async ({ page }) => {
    // Replace the pinned program with a single, separately pinned test probe.
    // No extra source, origin or script permission is granted to the document.
    // Require the browser's CSP event so a generic fetch failure cannot pass.
    const probe = `(async () => {
        async function denied(read) {
            try { await read(); return false; } catch (error) { return error.name === 'SecurityError'; }
        }
        const violation = new Promise(resolve => {
            document.addEventListener('securitypolicyviolation', event => {
                if (event.effectiveDirective === 'connect-src') resolve(event.disposition);
            });
        });
        const connected = await fetch('data:text/plain,blocked').then(() => true, () => false);
        parent.postMessage({
            origin: window.origin,
            parentDOM: await denied(() => parent.document),
            cookies: await denied(() => document.cookie),
            local: await denied(() => localStorage),
            session: await denied(() => sessionStorage),
            indexedDB: await denied(() => indexedDB.databases()),
            unpinned: window.unpinned === true,
            connected,
            connectionPolicy: connected ? null : await violation,
        }, '*');
    })();`;
    const hash = (script: string) => 'sha256-' + createHash('sha256').update(script).digest('base64');
    const srcdoc = widgetRendererDocument()
        .replace(hash(homeWidgetScript), hash(probe))
        .replace(homeWidgetScript, 'window.unpinned = true;</script><script>' + probe);
    const result = await page.locator('iframe').evaluate((frame: HTMLIFrameElement, html) => {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Pinned Home widget probe did not respond')), 5000);
            window.addEventListener('message', event => {
                if (event.source !== frame.contentWindow) return;
                clearTimeout(timeout);
                resolve({ origin: event.origin, data: event.data });
            });
            frame.srcdoc = html;
        });
    }, srcdoc);
    expect(result).toEqual({
        origin: 'null',
        data: {
            origin: 'null', parentDOM: true, cookies: true, local: true, session: true,
            indexedDB: true, unpinned: false, connected: false, connectionPolicy: 'enforce',
        },
    });
});
