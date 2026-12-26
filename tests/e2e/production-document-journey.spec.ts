import { expect, test, type Page, type Locator } from '@playwright/test';
import type { Editor } from '@tiptap/core';
import { writeFile } from 'node:fs/promises';

const recoveryScripts = new WeakMap<Page, string[]>();

test.describe('local document recovery faults', () => {
    test.describe.configure({ timeout: 90_000 });
    test.beforeEach(async ({ context, page }) => {
        const scripts: string[] = []; recoveryScripts.set(page, scripts);
        page.on('request', request => { if (request.resourceType() === 'script') scripts.push(request.url()); });
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            return url.hostname === '127.0.0.1' || url.protocol === 'blob:' || url.protocol === 'data:'
                ? route.continue() : route.abort('blockedbyclient');
        });
        await page.goto('/__or3-document-journey-test');
        await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 45_000 });
    });

    async function imageRows(page: Page) {
        // Native IndexedDB bypasses Dexie's logical aliases; inspect the
        // activated v32 namespace rather than retained legacy stores.
        return page.evaluate(async () => {
            let meta = 0; let blobs = 0; let referenced = false;
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const open = indexedDB.open(name); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
                });
                try {
                    if (['current_file_meta', 'current_file_blobs', 'current_posts'].every(table => db.objectStoreNames.contains(table))) {
                        const tx = db.transaction(['current_file_meta', 'current_file_blobs', 'current_posts'], 'readonly');
                        const rows = <T>(table: string) => new Promise<T[]>((resolve, reject) => {
                            const request = tx.objectStore(table).getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                        });
                        const [files, bytes, documents] = await Promise.all([rows<{ hash: string }>('current_file_meta'), rows('current_file_blobs'), rows<{ file_hashes?: string }>('current_posts')]);
                        meta += files.length; blobs += bytes.length;
                        referenced ||= files.some(file => documents.some(document => document.file_hashes?.includes(file.hash)));
                    }
                } finally { db.close(); }
            }
            return { meta, blobs, referenced };
        });
    }
    const intakePng = { name: 'synthetic-document-intake.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=', 'base64') };

    test('selection toolbar stays clear of text while scrolling', async ({ page }, info) => {
        // Mirror the shell's interface zoom and inverse document zoom in this isolated fixture.
        await page.evaluate(() => {
            document.documentElement.style.setProperty('--app-ui-zoom', '0.8');
            document.body.style.zoom = '0.8';
        });
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.fill(Array.from({ length: 35 }, (_, index) => `Paragraph ${index} selectable text`).join('\n'));
        const paragraph = body.locator('p').filter({ hasText: 'Paragraph 20 selectable text' });
        await paragraph.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await paragraph.dblclick({ position: { x: 20, y: 10 } });
        const menu = page.locator('.selection-menu');
        await expect(menu).toBeVisible();
        const isClear = () => page.evaluate(() => {
            const selection = window.getSelection();
            const menu = document.querySelector('.selection-menu')!.getBoundingClientRect();
            const rect = selection!.getRangeAt(0).getBoundingClientRect();
            return (menu.bottom <= rect.top && rect.top - menu.bottom <= 24)
                || (menu.top >= rect.bottom && menu.top - rect.bottom <= 24);
        });
        await expect.poll(isClear).toBe(true);
        await page.locator('.editor-scroll').evaluate(element => {
            element.style.scrollBehavior = 'auto';
            element.scrollTop += 30;
        });
        await expect.poll(isClear).toBe(true);
        await page.screenshot({ path: info.outputPath('selection-toolbar-scrolled.png') });
        await menu.getByRole('button', { name: 'Bold', exact: true }).click();
        await expect(paragraph.locator('strong')).toHaveText('Paragraph');
    });

    test('image selection hides text formatting while text selection still shows it', async ({ page }, info) => {
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.fill('Selectable text');
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        // Intake finishes asynchronously and moves the caret when it inserts.
        await expect(page.locator('.or3-document-image img')).toBeVisible();
        const paragraph = body.locator('p').filter({ hasText: 'Selectable text' });
        await paragraph.dblclick({ position: { x: 20, y: 10 } });
        await expect(page.locator('.selection-menu')).toBeVisible();
        await page.locator('.or3-document-image img').click();
        await expect(page.getByRole('textbox', { name: 'Image alt text' })).toBeVisible();
        await expect(page.locator('.selection-menu')).toBeHidden();
        await paragraph.dblclick({ position: { x: 20, y: 10 } });
        await expect(page.locator('.selection-menu')).toBeVisible();
        await page.screenshot({ path: info.outputPath('text-selection-menu.png') });
    });

    test('image controls identify resizing and preserve alignment after reload', async ({ page }, info) => {
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        const image = page.locator('.or3-document-image');
        await image.locator('img').click();
        await expect(image.locator('.image-size')).toContainText('Resize');
        const slider = page.getByRole('slider', { name: 'Image width' });
        await slider.focus();
        await slider.press('Home');
        for (let i = 0; i < 5; i++) await slider.press('ArrowRight');
        await expect(slider).toHaveAttribute('aria-valuenow', '50');
        for (const align of ['left', 'center', 'right']) {
            const button = page.getByRole('button', { name: `Align image ${align}`, exact: true });
            await button.click();
            await expect(button).toHaveAttribute('aria-pressed', 'true');
            await expect(image).toHaveAttribute('data-align', align);
            await expect.poll(() => image.evaluate((element, expected) => {
                const outer = element.getBoundingClientRect();
                const frame = element.querySelector('.image-frame')!.getBoundingClientRect();
                const left = frame.left - outer.left;
                const right = outer.right - frame.right;
                return expected === 'left' ? Math.abs(left) < 1 : expected === 'right'
                    ? Math.abs(right) < 1 : Math.abs(left - right) < 1;
            }, align)).toBe(true);
        }
        // Observe the canonical row, rather than treating the live editor as a save receipt.
        const id = (await page.getByTestId('document-journey-id').textContent())!.trim();
        await expect.poll(() => page.evaluate(async documentId => {
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                try {
                    if (!db.objectStoreNames.contains('current_posts')) continue;
                    const row = await new Promise<{ content: string } | undefined>((resolve, reject) => {
                        const request = db.transaction('current_posts').objectStore('current_posts').get(documentId);
                        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                    });
                    if (row) {
                        const attrs = JSON.parse(row.content).content.find((node: { type: string }) => node.type === 'or3Image')?.attrs;
                        return { align: attrs?.align, width: attrs?.width };
                    }
                } finally { db.close(); }
            }
            return null;
        }, id)).toEqual({ align: 'right', width: 50 });
        await page.reload();
        await image.locator('img').click();
        await expect(image).toHaveAttribute('data-align', 'right');
        await expect(page.getByRole('button', { name: 'Align image right', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('slider', { name: 'Image width' })).toHaveAttribute('aria-valuenow', '50');
        await page.setViewportSize({ width: 390, height: 844 });
        await expect.poll(() => image.locator('.image-controls').evaluate(element => {
            const bounds = element.getBoundingClientRect();
            return bounds.left >= 0 && bounds.right <= innerWidth;
        })).toBe(true);
        await page.screenshot({ path: info.outputPath('image-controls-mobile.png') });
    });

    test('a destroyed editor cancels an image intake held before file hashing completes', async ({ page }, info) => {
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveAttribute('contenteditable', 'true');
        await page.evaluate(image => {
            const original = crypto.subtle.digest.bind(crypto.subtle);
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            const probe = { entered: 0, completed: false, release };
            crypto.subtle.digest = async (...args: Parameters<typeof original>) => {
                // Background workspace operations can hash other payloads before the image.
                const input = args[1];
                if (probe.entered === 0 && input instanceof ArrayBuffer && input.byteLength === image.length
                    && new Uint8Array(input).every((byte, index) => byte === image[index])) {
                    probe.entered++; await gate;
                    const result = await original(...args); probe.completed = true; return result;
                }
                return original(...args);
            };
            (window as unknown as { imageIntakeProbe: typeof probe }).imageIntakeProbe = probe;
        }, Array.from(intakePng.buffer));
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        await expect.poll(() => page.evaluate(() => (window as unknown as { imageIntakeProbe: { entered: number } }).imageIntakeProbe.entered)).toBe(1);
        await page.evaluate(() => {
            (document.querySelector('[aria-label="Document body"]') as unknown as { editor: { destroy: () => void } }).editor.destroy();
            (window as unknown as { imageIntakeProbe: { release: () => void } }).imageIntakeProbe.release();
        });
        await expect.poll(() => page.evaluate(() => (window as unknown as { imageIntakeProbe: { completed: boolean } }).imageIntakeProbe.completed)).toBe(true);
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const result = await imageRows(page); expect(result).toEqual({ meta: 0, blobs: 0, referenced: false });
        const path = info.outputPath('destroyed-editor-intake.json');
        await writeFile(path, JSON.stringify({ ...result, boundary: 'actual Chromium mounted editor destroyed during synthetic digest gate', externalRequests: 'denied' }, null, 2));
        await info.attach('destroyed-editor-intake', { path, contentType: 'application/json' });
    });

    test('an image intake quota failure is visible and retry preserves the attachment after reload', async ({ page }, info) => {
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveAttribute('contenteditable', 'true');
        await page.evaluate(() => {
            const original = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                if (this.name === 'current_file_blobs') throw new DOMException('Synthetic image intake quota', 'QuotaExceededError');
                return original.apply(this, args);
            };
            (window as unknown as { restoreImageIntake: () => void }).restoreImageIntake = () => { IDBObjectStore.prototype.put = original; };
        });
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        await expect(page.getByRole('alert')).toContainText('Image could not be added');
        expect(await imageRows(page)).toEqual({ meta: 0, blobs: 0, referenced: false });
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Initial document text.');
        await page.evaluate(() => (window as unknown as { restoreImageIntake: () => void }).restoreImageIntake());
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        await expect(page.locator('.or3-document-image img')).toBeVisible();
        await expect.poll(() => imageRows(page)).toEqual({ meta: 1, blobs: 1, referenced: true });
        await page.reload();
        await expect(page.locator('.or3-document-image img')).toBeVisible({ timeout: 45_000 });
        const path = info.outputPath('image-intake-quota-recovery.json');
        await writeFile(path, JSON.stringify({ ...await imageRows(page), externalRequests: 'denied', reloadPreviewVisible: true }, null, 2));
        await info.attach('image-intake-quota-recovery', { path, contentType: 'application/json' });
    });

    test('a partial image batch retains its committed first image and retries the rejected second image', async ({ page }, info) => {
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveAttribute('contenteditable', 'true');
        const second = { ...intakePng, name: 'synthetic-second-image.png',
            buffer: Buffer.concat([intakePng.buffer, Buffer.from('synthetic-second-file')]) };
        await page.evaluate(() => {
            const original = IDBObjectStore.prototype.put;
            let writes = 0;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                if (this.name === 'current_file_blobs' && ++writes === 2) {
                    throw new DOMException('Synthetic second image quota', 'QuotaExceededError');
                }
                return original.apply(this, args);
            };
            (window as unknown as { restoreImageBatch: () => void }).restoreImageBatch = () => { IDBObjectStore.prototype.put = original; };
        });
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles([intakePng, second]);
        await expect(page.getByRole('alert')).toContainText('Image could not be added');
        await expect(page.locator('.or3-document-image img')).toHaveCount(1);
        await expect.poll(() => imageRows(page)).toEqual({ meta: 1, blobs: 1, referenced: true });
        await page.evaluate(() => (window as unknown as { restoreImageBatch: () => void }).restoreImageBatch());
        await page.reload();
        await expect(page.locator('.or3-document-image img')).toBeVisible({ timeout: 45_000 });
        expect(await imageRows(page)).toEqual({ meta: 1, blobs: 1, referenced: true });
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(second);
        await expect(page.locator('.or3-document-image img')).toHaveCount(2);
        await expect.poll(() => imageRows(page)).toEqual({ meta: 2, blobs: 2, referenced: true });
        await page.reload();
        await expect(page.locator('.or3-document-image img')).toHaveCount(2, { timeout: 45_000 });
        const references = await page.evaluate(async () => {
            const results: Array<{ files: number; allReferenced: boolean }> = [];
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                try {
                    if (!['current_file_meta', 'current_posts'].every(table => db.objectStoreNames.contains(table))) continue;
                    const tx = db.transaction(['current_file_meta', 'current_posts'], 'readonly');
                    const rows = <T>(table: string) => new Promise<T[]>((resolve, reject) => {
                        const request = tx.objectStore(table).getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                    });
                    const [files, documents] = await Promise.all([rows<{ hash: string }>('current_file_meta'), rows<{ file_hashes?: string }>('current_posts')]);
                    results.push({ files: files.length, allReferenced: files.every(file => documents.some(document => document.file_hashes?.includes(file.hash))) });
                } finally { db.close(); }
            }
            return results;
        });
        expect(references.some(row => row.files === 2 && row.allReferenced)).toBe(true);
        expect(references.every(row => row.allReferenced)).toBe(true);
        const path = info.outputPath('partial-image-batch.json');
        await writeFile(path, JSON.stringify({ ...await imageRows(page), references, externalRequests: 'denied',
            firstImageSurvivedRejectedSecondTransaction: true, explicitSecondRetry: true, reloadImageCount: 2 }, null, 2));
        await info.attach('partial-image-batch', { path, contentType: 'application/json' });
    });

    test('an image committed before a rejected document save stays retryable until its reference is durable', async ({ page }, info) => {
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveAttribute('contenteditable', 'true');
        await page.evaluate(() => {
            const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_posts') throw new DOMException('Synthetic document reference quota', 'QuotaExceededError');
                return put.apply(this, args);
            };
            (window as unknown as { restoreDocumentReferencePut: () => void }).restoreDocumentReferencePut = () => { IDBObjectStore.prototype.put = put; };
        });
        await page.locator('input[type="file"][accept="image/*"]').setInputFiles(intakePng);
        await expect(page.locator('.or3-document-image img')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Retry document save', exact: true })).toBeVisible();
        expect(await imageRows(page)).toEqual({ meta: 1, blobs: 1, referenced: false });
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        await page.reload({ timeout: 10_000 }).catch(() => {});
        expect(dialogs).toEqual(['beforeunload']);
        await expect(page.locator('.or3-document-image img')).toBeVisible();
        await page.evaluate(() => (window as unknown as { restoreDocumentReferencePut: () => void }).restoreDocumentReferencePut());
        await page.getByRole('button', { name: 'Retry document save', exact: true }).click();
        await expect.poll(() => imageRows(page)).toEqual({ meta: 1, blobs: 1, referenced: true });
        await expect(page.getByRole('button', { name: 'Retry document save', exact: true })).toBeHidden();
        await page.reload();
        await expect(page.locator('.or3-document-image img')).toBeVisible({ timeout: 45_000 });
        expect(dialogs).toEqual(['beforeunload']);
        const path = info.outputPath('image-document-reference-retry.json');
        await writeFile(path, JSON.stringify({ ...await imageRows(page), dialogs,
            externalRequests: 'denied', savedBlobBeforeRejectedDocumentReference: true, reloadPreviewVisible: true }, null, 2));
        await info.attach('image-document-reference-retry', { path, contentType: 'application/json' });
    });

    for (const boundary of ['node removal', 'workspace switch'] as const) {
        test(`a delayed document image does not create a URL after ${boundary}`, async ({ page }, info) => {
            const clientURL = recoveryScripts.get(page)?.find(url => /\/db\/client\.ts(?:\?|$)/.test(url));
            expect(clientURL).toBeTruthy();
            await page.evaluate(async (url) => {
                const client = await import(url!);
                const db = client.getDb();
                const originalGet = db.file_blobs.get.bind(db.file_blobs);
                const blob = new Blob(['Synthetic delayed image bytes'], { type: 'image/png' });
                let finish!: () => void;
                const delayed = new Promise(resolve => { finish = () => resolve({ hash: 'synthetic-delayed-image', blob }); });
                const probe = { reads: 0, urls: 0, finish, client };
                db.file_blobs.get = (key: unknown) => {
                    if (key === 'synthetic-delayed-image') { probe.reads++; return delayed; }
                    return originalGet(key);
                };
                const create = URL.createObjectURL.bind(URL);
                URL.createObjectURL = (value) => { if (value === blob) probe.urls++; return create(value); };
                (window as unknown as { imageRecoveryProbe: typeof probe }).imageRecoveryProbe = probe;
                const editor = (document.querySelector('[aria-label="Document body"]') as unknown as {
                    editor: { commands: { insertContent: (value: unknown) => void } }
                }).editor;
                editor.commands.insertContent({ type: 'or3Image', attrs: { hash: 'synthetic-delayed-image' } });
            }, clientURL);
            await expect(page.locator('.or3-document-image')).toContainText('Loading image');
            await expect.poll(() => page.evaluate(() => (window as unknown as {
                imageRecoveryProbe: { reads: number }
            }).imageRecoveryProbe.reads)).toBe(1);
            await page.evaluate((boundary) => {
                const probe = (window as unknown as { imageRecoveryProbe: { finish: () => void;
                    client: { setActiveWorkspaceDb: (id: string) => void } } }).imageRecoveryProbe;
                if (boundary === 'workspace switch') probe.client.setActiveWorkspaceDb('synthetic-image-recovery-other');
                else (document.querySelector('[aria-label="Document body"]') as unknown as {
                    editor: { commands: { setContent: (value: unknown) => void } }
                }).editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] });
            }, boundary);
            await expect(page.locator('.or3-document-image')).toHaveCount(0);
            await page.evaluate(() => (window as unknown as { imageRecoveryProbe: { finish: () => void } }).imageRecoveryProbe.finish());
            // Cross two rendering frames so the fulfilled read and node cleanup settle.
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            const result = await page.evaluate(() => {
                const probe = (window as unknown as { imageRecoveryProbe: { reads: number; urls: number } }).imageRecoveryProbe;
                return { reads: probe.reads, urls: probe.urls };
            });
            expect(result).toEqual({ reads: 1, urls: 0 });
            await info.attach('delayed-image-ownership', { body: JSON.stringify({ boundary, ...result,
                evidence: 'actual mounted editor in Chromium; deterministic deferred local blob read; external requests denied' }), contentType: 'application/json' });
        });
    }

    test('a delayed document read cannot replace a newer committed editor buffer', async ({ page }, info) => {
        const scripts = recoveryScripts.get(page) ?? [];
        const clientURL = scripts.find(url => /\/db\/client\.ts(?:\?|$)/.test(url));
        const storeURL = scripts.find(url => /\/useDocumentsStore\.ts(?:\?|$)/.test(url));
        expect(clientURL).toBeTruthy(); expect(storeURL).toBeTruthy();
        await page.evaluate(async ({ clientURL, storeURL }) => {
            const client = await import(clientURL!); const store = await import(storeURL!);
            const db = client.getDb(); const id = localStorage.getItem('or3:e2e:production-document-id')!;
            const get = db.posts.get.bind(db.posts); let armed = true;
            let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
            const probe = { captured: false, settled: false, capturedContent: undefined as unknown, release, read: undefined as unknown,
                record: () => store.useDocumentState(id, db).record?.content };
            db.posts.get = (key: unknown) => {
                const read = get(key);
                if (!armed || key !== id) return read;
                armed = false;
                return read.then(async (row: unknown) => { probe.captured = true; probe.capturedContent = (row as { content?: unknown } | undefined)?.content; await gate; return row; });
            };
            probe.read = store.loadDocument(id, db).finally(() => { probe.settled = true; db.posts.get = get; });
            (window as unknown as { delayedDocumentRead: typeof probe }).delayedDocumentRead = probe;
        }, { clientURL, storeURL });
        await expect.poll(() => page.evaluate(() => (window as unknown as { delayedDocumentRead: { captured: boolean } }).delayedDocumentRead.captured)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { delayedDocumentRead: { settled: boolean } }).delayedDocumentRead.settled)).toBe(false);
        const body = page.getByRole('textbox', { name: 'Document body' }); const marker = 'Newer committed document survives a late read';
        await body.fill(marker);
        await expect(page.getByTestId('persisted-document-body')).toHaveText(marker);
        expect(await page.evaluate(() => (window as unknown as { delayedDocumentRead: { settled: boolean } }).delayedDocumentRead.settled)).toBe(false);
        const result = await page.evaluate(async () => {
            const probe = (window as unknown as { delayedDocumentRead: { release: () => void; read: Promise<unknown>; capturedContent: unknown; record: () => unknown } }).delayedDocumentRead;
            probe.release(); await probe.read; return { record: probe.record(), captured: probe.capturedContent };
        });
        expect(JSON.stringify(result.captured)).toContain('Initial document text.');
        const record = result.record; expect(JSON.stringify(record)).toContain(marker);
        await expect(body).toHaveText(marker);
        await body.press('End'); await page.keyboard.type(' with a subsequent edit');
        await expect(page.getByTestId('persisted-document-body')).toHaveText(marker + ' with a subsequent edit');
        await page.reload();
        await expect(body).toHaveText(marker + ' with a subsequent edit', { timeout: 45_000 });
        const path = info.outputPath('late-document-read.json');
        await writeFile(path, JSON.stringify({ capturedReadContent: result.captured, recordAfterLateRead: record, restoredText: await body.innerText(),
            externalRequests: 'denied', fault: 'deferred native IndexedDB read receipt through the production store' }, null, 2));
        await info.attach('late-document-read', { path, contentType: 'application/json' });
    });

    test('AI review navigation keeps inline decisions above the dock', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 650 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const sessionsURL = recoveryScripts.get(page)?.find(url => /\/useDocumentEditorSessions\.ts(?:\?|$)/.test(url));
        expect(sessionsURL).toBeTruthy();
        const id = (await page.getByTestId('document-journey-id').textContent())!.trim();
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.evaluate(async (element, { sessionsURL, id }) => {
            const { getActiveDocumentEditorSession } = await import(sessionsURL!);
            const editor = (element as HTMLElement & { editor: Editor }).editor;
            const filler = Array.from({ length: 12 }, (_, index) => `<p>Nearby note ${index + 1} with enough text to leave space between edits.</p>`).join('');
            editor.commands.setContent(`<h2>First change</h2>${filler}<h2>Second change</h2>${filler}`);
            editor.commands.setTextSelection(1);
            const session = getActiveDocumentEditorSession(id)!;
            await session.ensureLocalDurability();
            const requestId = 'mobile-review-dock';
            const { snapshotId } = JSON.parse(session.getChatContext!(requestId));
            session.executeChatTool!('propose_edits', JSON.stringify({
                documentId: id, snapshotId, operations: [
                    { kind: 'replace_block', ref: 'b1', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Reviewing first' }] }] },
                    { kind: 'replace_block', ref: 'b14', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Reviewing second' }] }] },
                ],
            }), requestId);
        }, { sessionsURL, id });
        const review = page.locator('.review-bar');
        await expect(page.locator('.document-ai-status-pill')).toContainText('Read-only until you accept or reject');
        const expectInlineDecisions = async (title: string) => {
            const hunk = body.locator('.document-ai-hunk.is-active');
            await expect(hunk.locator('.document-ai-hunk-title')).toHaveText(title);
            await expect.poll(() => hunk.evaluate(element => {
                const pane = element.closest('.editor-scroll')!.getBoundingClientRect();
                const dock = document.querySelector('.ai-composer-dock')!.getBoundingClientRect();
                return [...element.querySelectorAll('.document-ai-hunk-decisions button')].every(button => {
                    const rect = button.getBoundingClientRect();
                    return rect.top >= pane.top && rect.bottom <= dock.top - 2 &&
                        button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
                });
            })).toBe(true);
        };

        await review.getByRole('button', { name: 'Next', exact: true }).click();
        await expectInlineDecisions('Reviewing second');
        await review.getByRole('button', { name: 'Previous', exact: true }).click();
        await expectInlineDecisions('Reviewing first');
        await expect(review.getByText(/discards unaccepted suggestions/)).toBeVisible();
        const unload = page.waitForEvent('dialog');
        const reloading = page.reload();
        const warning = await unload;
        await warning.accept();
        expect(warning.type()).toBe('beforeunload');
        await reloading;
        await expect(body.locator('h2')).toHaveText(['First change', 'Second change']);
        await expect(review).toHaveCount(0);
    });

    for (const control of ['inline', 'dock', 'all'] as const) test(`AI review ${control} acceptance saves a recoverable checkpoint and keeps rich formatting`, async ({ page }, info) => {
        const errors: string[] = [];
        const workers: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('worker', worker => workers.push(worker.url()));
        if (control === 'dock') {
            await page.addInitScript(() => {
                localStorage.setItem('activeTheme', 'blank');
                localStorage.setItem('theme', 'dark');
            });
            await page.reload();
            await expect(page.locator('html')).toHaveClass(/\bdark\b/);
            await expect(page.locator('html')).toHaveAttribute('data-theme', 'blank');
        }
        const scripts = recoveryScripts.get(page) ?? [];
        const sessionsURL = scripts.find(url => /\/useDocumentEditorSessions\.ts(?:\?|$)/.test(url));
        const revisionsURL = scripts.find(url => /\/document-revisions\.ts(?:\?|$)/.test(url));
        expect(sessionsURL).toBeTruthy(); expect(revisionsURL).toBeTruthy();
        const id = (await page.getByTestId('document-journey-id').textContent())!.trim();
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.evaluate(async (element, { sessionsURL, id }) => {
            const { getActiveDocumentEditorSession } = await import(sessionsURL!);
            const editor = (element as HTMLElement & { editor: Editor }).editor;
            editor.commands.setContent('<h2>Original <em>heading</em></h2><p>Unchanged body</p>');
            editor.commands.setTextSelection(1);
            const session = getActiveDocumentEditorSession(id)!;
            await session.ensureLocalDurability();
            const requestId = 'worker-checkpoint-review';
            const { snapshotId } = JSON.parse(session.getChatContext!(requestId));
            session.executeChatTool!('propose_edits', JSON.stringify({ documentId: id, snapshotId, operations: [{
                kind: 'replace_block', ref: 'b1', content: [
                    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Revised heading' }] },
                    { type: 'paragraph', content: [{ type: 'text', text: 'Bold words', marks: [{ type: 'bold' }] }, { type: 'text', text: ' and plain words.' }] },
                ],
            }] }), requestId);
        }, { sessionsURL, id });
        await expect(page.locator('.is-before .document-ai-hunk-pane-text h2 em')).toHaveText('heading');
        const after = page.locator('.is-after .document-ai-hunk-pane-text');
        await expect(after.locator('h2')).toHaveText('Revised heading');
        await expect(after.locator('p strong')).toHaveText('Bold words');
        expect(await after.evaluate(element => {
            const heading = getComputedStyle(element.querySelector('h2')!);
            const paragraph = getComputedStyle(element.querySelector('p')!);
            const strong = getComputedStyle(element.querySelector('strong')!);
            return parseFloat(heading.fontSize) > parseFloat(paragraph.fontSize)
                && Number(strong.fontWeight) > Number(paragraph.fontWeight);
        })).toBe(true);
        if (control === 'dock') {
            const ratios = await page.locator('.document-ai-hunk-pane').evaluateAll(panes => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1;
                const ctx = canvas.getContext('2d')!;
                const luminance = (value: string) => {
                    ctx.clearRect(0, 0, 1, 1);
                    ctx.fillStyle = value;
                    ctx.fillRect(0, 0, 1, 1);
                    const [r = 0, g = 0, b = 0] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
                        .map(n => n / 255)
                        .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
                    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                };
                return panes.flatMap(pane => {
                    const background = luminance(getComputedStyle(pane).backgroundColor);
                    return Array.from(pane.querySelectorAll('.document-ai-hunk-pane-label, .document-ai-hunk-pane-text h2'))
                        .map(text => luminance(getComputedStyle(text).color))
                        .map(foreground => (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05));
                });
            });
            expect(ratios).toHaveLength(4);
            for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
        }
        await page.screenshot({ path: info.outputPath('formatted-review.png'), animations: 'disabled' });
        if (control === 'inline') {
            // A transport-only failure uses the loaded codec automatically,
            // preserving the same before-edit checkpoint without a user retry.
            await page.evaluate(() => {
                const original = Worker.prototype.postMessage;
                const fault = { count: 0 };
                (window as unknown as { revisionWorkerFault: typeof fault }).revisionWorkerFault = fault;
                Worker.prototype.postMessage = function (...args: Parameters<typeof original>) {
                    if (args[0]?.kind === 'encode') {
                        Worker.prototype.postMessage = original;
                        fault.count++;
                        throw new DOMException('Synthetic checkpoint transport failure', 'DataCloneError');
                    }
                    return original.apply(this, args);
                };
            });
        }
        if (control === 'dock') {
            const desktopViewport = page.viewportSize()!;
            for (const width of [320, 390]) {
                await page.setViewportSize({ width, height: 844 });
                const card = page.locator('.document-ai-composer.reviewing');
                const heading = card.getByText('Review changes', { exact: true });
                const box = (await card.boundingBox())!;
                const titleBox = (await heading.boundingBox())!;
                expect(titleBox.x - box.x).toBeGreaterThanOrEqual(14);
                const row = card.locator('.review-bar-decisions');
                for (const label of ['Reject', 'Accept', 'Accept all']) {
                    const button = row.getByRole('button', { name: label, exact: true });
                    await expect(button).toBeInViewport({ ratio: 1 });
                    const bounds = (await button.boundingBox())!;
                    expect(bounds.x + bounds.width).toBeLessThanOrEqual(box.x + box.width - 14);
                    expect(bounds.y + bounds.height).toBeLessThanOrEqual(box.y + box.height - 12);
                }
            }
            await page.screenshot({ path: info.outputPath('review-card-phone.png'), animations: 'disabled' });
            await page.setViewportSize(desktopViewport);
            // A rejected checkpoint must leave the proposal retryable without
            // mutating the body or leaking the button handler's rejection.
            await page.evaluate(() => {
                const original = IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                    if (this.name === 'current_posts' && args[0]?.postType === 'or3:document-revision') {
                        IDBObjectStore.prototype.put = original;
                        throw new DOMException('Synthetic checkpoint storage failure', 'QuotaExceededError');
                    }
                    return original.apply(this, args);
                };
            });
            await page.locator('.review-accept').click();
            await expect(page.locator('.document-ai-composer .error-message')).toContainText('Synthetic checkpoint storage failure');
            await expect(page.getByTestId('persisted-document-body')).toHaveText('Original headingUnchanged body');
            await expect(page.locator('.review-bar')).toBeVisible();
        }
        await page.locator(control === 'inline' ? '.document-ai-hunk-accept' : control === 'dock' ? '.review-accept' : '.review-accept-all').click();
        await expect(page.locator('.review-bar')).toBeHidden();
        await expect(page.locator('.document-ai-composer .error-message')).toBeHidden();
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Revised headingBold words and plain words.Unchanged body');
        const checkpoint = await page.evaluate(async ({ revisionsURL, id }) => {
            const { listCompleteDocumentRevisions } = await import(revisionsURL!);
            const revisions = await listCompleteDocumentRevisions(id);
            return revisions.find((revision: { manifest: { source: string } }) => revision.manifest.source === 'ai')?.snapshot.content;
        }, { revisionsURL, id });
        expect(checkpoint?.content[0]).toMatchObject({ type: 'heading', attrs: { level: 2 }, content: [
            { type: 'text', text: 'Original ' }, { type: 'text', text: 'heading', marks: [{ type: 'italic' }] },
        ] });
        if (control === 'inline') {
            expect(await page.evaluate(() => (window as unknown as { revisionWorkerFault: { count: number } }).revisionWorkerFault.count)).toBe(1);
        } else expect(workers.some(url => url.includes('document-revision.worker'))).toBe(true);
        expect(errors).toEqual([]);
        await page.reload();
        await expect(body.locator('h2')).toHaveText('Revised heading', { timeout: 45_000 });
        await expect(body.locator('p strong')).toHaveText('Bold words');
    });

    test('inline AI review accepts Enter and Space once per activation in a locked editor', async ({ page }, info) => {
        const scripts = recoveryScripts.get(page) ?? [];
        const operationsURL = scripts.find(url => /\/document-ai-operations\.ts(?:\?|$)/.test(url));
        const hunksURL = scripts.find(url => /\/document-ai-hunks\.ts(?:\?|$)/.test(url));
        expect(operationsURL).toBeTruthy(); expect(hunksURL).toBeTruthy();
        await page.getByRole('textbox', { name: 'Document body' }).evaluate(async (element, { operationsURL, hunksURL }) => {
            const { freezeDocumentForAi } = await import(operationsURL!);
            const { createDocumentAiHunks } = await import(hunksURL!);
            const editor = (element as HTMLElement & { editor: Editor }).editor;
            const snapshot = freezeDocumentForAi(editor);
            const hunks = createDocumentAiHunks([{ kind: 'insert_end', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keyboard review evidence' }] }] }], snapshot);
            const receipt = { activations: 0 };
            (window as unknown as { keyboardReviewReceipt: typeof receipt }).keyboardReviewReceipt = receipt;
            editor.commands.setDocumentAiHunkHandlers({ onAcceptHunk: () => { receipt.activations++; } });
            editor.commands.setDocumentAiHunks({ snapshot, hunks });
            editor.setEditable(false, false);
        }, { operationsURL, hunksURL });
        const button = page.locator('.document-ai-hunk-accept');
        await button.focus();
        await page.keyboard.press('Enter');
        await expect.poll(() => page.evaluate(() => (window as unknown as { keyboardReviewReceipt: { activations: number } }).keyboardReviewReceipt.activations)).toBe(1);
        await button.focus();
        await page.keyboard.press('Space');
        await expect.poll(() => page.evaluate(() => (window as unknown as { keyboardReviewReceipt: { activations: number } }).keyboardReviewReceipt.activations)).toBe(2);
        await info.attach('keyboard-review', { body: JSON.stringify({ keys: ['Enter', 'Space'], activations: 2 }), contentType: 'application/json' });
    });

    test('refresh before the capture debounce protects the unsaved document', async ({ page }, info) => {
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.click();
        await body.fill('Immediate refresh recovery marker');
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        // Reload is refused until the captured edit is actually durable.
        await page.reload({ timeout: 10_000 }).catch(() => {});
        expect(dialogs).toEqual(['beforeunload']);
        await expect(body).toContainText('Immediate refresh recovery marker', { timeout: 30_000 });
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Immediate refresh recovery marker');
        await page.reload();
        await expect(body).toContainText('Immediate refresh recovery marker', { timeout: 30_000 });
        await info.attach('refresh-recovery', { body: JSON.stringify({ dialogs, recovered: await body.textContent() }), contentType: 'application/json' });
    });

    for (const fault of ['quota', 'abort'] as const) test(`${fault} failure is visible and explicit retry saves the retained edit`, async ({ page }, info) => {
        await page.evaluate((fault) => {
            const original = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                if (this.name !== 'current_posts') return original.apply(this, args);
                if (fault === 'quota') throw new DOMException('Synthetic storage full', 'QuotaExceededError');
                const request = original.apply(this, args);
                this.transaction.abort();
                return request;
            };
            (window as unknown as { restoreRecoveryPut: () => void }).restoreRecoveryPut = () => { IDBObjectStore.prototype.put = original; };
        }, fault);
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.fill('Quota retry recovery marker');
        await expect(page.getByRole('button', { name: 'Retry document save', exact: true })).toBeVisible();
        await expect(page.getByText('Your changes have not been saved locally.', { exact: true })).toBeVisible();
        await expect(body).toContainText('Quota retry recovery marker', { timeout: 30_000 });
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Initial document text.');
        await page.screenshot({ path: info.outputPath('quota-save-visible.png') });
        await page.evaluate(() => (window as unknown as { restoreRecoveryPut: () => void }).restoreRecoveryPut());
        await page.getByRole('button', { name: 'Retry document save', exact: true }).click();
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Quota retry recovery marker');
        await expect(page.getByRole('button', { name: 'Retry document save', exact: true })).toBeHidden();
        await page.reload();
        await expect(body).toContainText('Quota retry recovery marker', { timeout: 30_000 });
    });

    test('document AI prompt sends on Enter, adds a line on Shift+Enter, and lets the slash menu take Enter', async ({ page }) => {
        const prompt = page.getByRole('textbox', { name: 'Document AI prompt' });
        const keyURL = recoveryScripts.get(page)?.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
        expect(keyURL).toBeTruthy();
        await page.evaluate(async keyURL => {
            const { useUserApiKey } = await import(keyURL!);
            useUserApiKey().setKey('synthetic-document-ai-enter-key');
        }, keyURL);
        let requests = 0;
        await page.route('**/api/openrouter/stream', async route => {
            requests++;
            await route.fulfill({ status: 200, contentType: 'text/event-stream',
                body: `data: ${JSON.stringify({ choices: [{ delta: { content: 'Finished.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n` });
        });
        await expect(prompt).toBeVisible();
        await prompt.click();
        await page.keyboard.type('/');
        const menu = page.locator('.tippy-box, [data-document-ai-slash-menu], [role="listbox"]').first();
        await expect(menu).toBeVisible();
        await page.keyboard.press('Enter');
        await page.waitForTimeout(600);
        expect(requests, 'Enter in the slash menu picks an action instead of sending').toBe(0);
        await prompt.fill('First line');
        await page.keyboard.press('Shift+Enter');
        await page.keyboard.type('Second line');
        await page.waitForTimeout(400);
        expect(requests, 'Shift+Enter adds a line instead of sending').toBe(0);
        await page.keyboard.press('Enter');
        await expect.poll(() => requests).toBe(1);
    });

    test('document AI centers its working status above the input and stops pulsing on cancel', async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const keyURL = recoveryScripts.get(page)?.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
        expect(keyURL).toBeTruthy();
        await page.evaluate(async url => {
            const { useUserApiKey } = await import(url!);
            useUserApiKey().setKey('synthetic-document-ai-status-key');
        }, keyURL);
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/api/openrouter/stream', async route => {
            await hold;
            await route.abort().catch(() => {});
        });
        const body = page.locator('.document-content');
        const prompt = page.getByRole('textbox', { name: 'Document AI prompt' });
        const composer = page.getByLabel('Document AI', { exact: true });
        const status = page.locator('.document-ai-status-pill');
        const stop = page.getByRole('button', { name: 'Stop AI', exact: true });
        try {
            await prompt.fill('Make the document clearer.');
            const before = (await composer.boundingBox())!;
            await page.getByRole('button', { name: 'Send to document AI', exact: true }).click();
            await expect(status).toBeVisible();
            await expect(stop).toBeVisible();
            await expect(status).toContainText('Read-only until');
            await expect(body.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
            await expect(body).toHaveCSS('animation-name', /^document-ai-content-pulse/);
            await expect.poll(() => body.evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(0.98);
            const assertLayout = async () => {
                const badge = (await status.boundingBox())!;
                const box = (await composer.boundingBox())!;
                expect(badge.y + badge.height).toBeLessThan(box.y);
                expect(Math.abs(badge.x + badge.width / 2 - (box.x + box.width / 2))).toBeLessThan(2);
                return box;
            };
            const mobileBox = await assertLayout();
            expect(Math.abs(mobileBox.height - before.height)).toBeLessThan(2);
            await page.screenshot({ path: info.outputPath('document-ai-working-phone.png') });
            await page.setViewportSize({ width: 1280, height: 900 });
            await assertLayout();
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await expect(body).toHaveCSS('animation-name', 'none');
            await expect(status.locator('.document-ai-status-spinner')).toHaveCSS('animation-name', 'none');
            await expect(status).toBeVisible();
            await stop.click();
            await expect(status).toBeHidden();
            await expect(stop).toBeHidden();
            await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveAttribute('contenteditable', 'true');
        } finally {
            release();
        }
    });

    test.describe('mobile Document AI send', () => {
        test.use({ hasTouch: true, viewport: { width: 390, height: 750 } });

        for (const orientation of ['portrait', 'landscape']) {
            test(`mobile Document AI Return adds a line without sending in ${orientation}`, async ({ page }) => {
                if (orientation === 'landscape') await page.setViewportSize({ width: 844, height: 390 });
                const keyURL = recoveryScripts.get(page)?.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
                expect(keyURL).toBeTruthy();
                await page.evaluate(async url => {
                    const { useUserApiKey } = await import(url!);
                    useUserApiKey().setKey('synthetic-document-ai-mobile-return-key');
                }, keyURL);
                const requests: string[] = [];
                await page.route('**/api/openrouter/stream', async route => {
                    const { messages } = route.request().postDataJSON() as {
                        messages: { role: string; content: string | { text?: string }[] }[];
                    };
                    const content = messages.findLast(message => message.role === 'user')?.content;
                    requests.push(typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join(''));
                    await route.fulfill({ status: 200, contentType: 'text/event-stream',
                        body: `data: ${JSON.stringify({ choices: [{ delta: { content: 'Finished.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n` });
                });
                const prompt = page.getByRole('textbox', { name: 'Document AI prompt' });
                await prompt.fill('Keep the introduction short.');
                await prompt.press('Enter');
                await page.keyboard.type('Leave the headings alone.');
                await expect(prompt.locator(':scope > p')).toHaveText([
                    'Keep the introduction short.',
                    'Leave the headings alone.',
                ]);
                expect(requests).toHaveLength(0);
                await page.getByRole('button', { name: 'Send to document AI', exact: true }).tap();
                await expect.poll(() => requests).toHaveLength(1);
                expect(requests[0]).toContain('Keep the introduction short.\nLeave the headings alone.');
            });
        }

        test('keeps the document reading position when the focused prompt blurs', async ({ page }) => {
            const keyURL = recoveryScripts.get(page)?.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
            expect(keyURL).toBeTruthy();
            await page.evaluate(async url => {
                const { useUserApiKey } = await import(url!);
                useUserApiKey().setKey('synthetic-document-ai-scroll-key');
            }, keyURL);
            let release!: () => void;
            const hold = new Promise<void>(resolve => { release = resolve; });
            await page.route(/\/api\/(?:openrouter\/stream|__or3-e2e\/chat\/completions)$/, async route => {
                await hold;
                await route.abort().catch(() => {});
            });
            try {
                const body = page.getByRole('textbox', { name: 'Document body' });
                await body.evaluate(element => {
                    const editor = (element as HTMLElement & { editor: Editor }).editor;
                    editor.commands.setContent(Array.from({ length: 36 }, (_, index) => `<p>Reading position paragraph ${index + 1}.</p>`).join(''));
                });
                const prompt = page.getByRole('textbox', { name: 'Document AI prompt' });
                await prompt.fill('Keep the introduction short.');
                const pane = page.locator('.editor-scroll');
                const before = await pane.evaluate(element => {
                    element.scrollTo({ top: 480, behavior: 'instant' });
                    return element.scrollTop;
                });
                expect(before).toBeGreaterThan(0);
                await expect(prompt).toBeFocused();
                await prompt.evaluate(element => {
                    // Model the native scroll correction at keyboard dismissal without assuming
                    // Playwright WebKit has a real on-screen keyboard.
                    element.addEventListener('blur', () => element.closest('.editor-scroll')?.scrollBy({
                        top: 30, behavior: 'instant',
                    }), { once: true });
                });
                await prompt.press('ControlOrMeta+Enter');
                await expect(page.getByRole('button', { name: 'Stop AI' })).toBeVisible();
                await expect(prompt).not.toBeFocused();
                await expect.poll(() => pane.evaluate((element, initial) => Math.abs(element.scrollTop - initial), before)).toBeLessThanOrEqual(2);
            } finally {
                release();
            }
        });
    });

    test('document AI keeps an interrupted prompt, retries online, and accepts existing edits offline', async ({ context, page }, info) => {
        const body = page.getByRole('textbox', { name: 'Document body' });
        const prompt = page.getByRole('textbox', { name: 'Document AI prompt' });
        const send = page.getByRole('button', { name: 'Send to document AI', exact: true });
        const keyURL = recoveryScripts.get(page)?.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
        expect(keyURL).toBeTruthy();
        await page.evaluate(async keyURL => {
            const { useUserApiKey } = await import(keyURL!);
            useUserApiKey().setKey('synthetic-document-ai-offline-key');
        }, keyURL);
        let requests = 0;
        let releaseFirst!: () => void;
        const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
        const sse = (delta: unknown, finishReason = 'stop') => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`;
        await page.route('**/api/openrouter/stream', async route => {
            const attempt = ++requests;
            if (attempt === 1) await firstResponse;
            await route.fulfill({ status: 200, contentType: 'text/event-stream', body: attempt === 2
                ? sse({ tool_calls: [{ index: 0, id: 'offline-retry-edit', type: 'function', function: {
                    name: 'propose_edits', arguments: JSON.stringify({ operations: [{ kind: 'insert_end', content: [
                        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Recovered AI edit' }] },
                    ] }] }),
                } }] }, 'tool_calls')
                : sse({ content: 'Finished.' }),
            }).catch(() => {}); // The deliberately interrupted fetch may already be gone.
        });
        try {
            // The panel is lazy-loaded; dev has no service worker to serve its chunk offline.
            await expect(prompt).toBeVisible();
            await context.setOffline(true);
            await expect(page.locator('.offline-message')).toContainText("You're offline");
            await page.locator('input[accept="image/*,application/pdf"]').setInputFiles(intakePng);
            await expect(page.locator('.attachment-name')).toHaveText(intakePng.name);
            await prompt.fill('Add a heading after the existing document.');
            await expect(send).toBeDisabled();
            await prompt.press('Enter');
            await page.waitForTimeout(600);
            expect(requests).toBe(0);
            await context.setOffline(false);
            await expect(send).toBeEnabled();
            await send.click();
            await expect.poll(() => requests).toBe(1);
            await expect(body).toHaveAttribute('contenteditable', 'false');
            await context.setOffline(true);
            await expect(page.getByRole('button', { name: 'Stop AI', exact: true })).toBeHidden();
            await expect(body).toHaveAttribute('contenteditable', 'true');
            await expect(page.locator('.document-ai-composer .error-message')).toContainText('connection was lost');
            await expect(prompt).toHaveText('Add a heading after the existing document.');
            await expect(page.locator('.attachment-name')).toHaveText(intakePng.name);
            releaseFirst();
            await page.screenshot({ path: info.outputPath('interrupted-ai-prompt.png') });
            await context.setOffline(false);
            await expect(send).toBeEnabled();
            await page.waitForTimeout(900);
            expect(requests).toBe(1); // Reconnect never replays a request automatically.
            await send.click();
            await expect(page.locator('.review-bar')).toBeVisible();
            await expect(page.locator('.is-after .document-ai-hunk-pane-text h2')).toHaveText('Recovered AI edit');
            expect(requests).toBe(3); // Tool proposal, then the final assistant turn.
            await expect(page.locator('.document-ai-composer .error-message')).toBeHidden();
            await context.setOffline(true);
            await expect(page.locator('.offline-message')).toBeVisible();
            await page.locator('.review-accept-all').click();
            await expect(page.locator('.review-bar')).toBeHidden();
            await expect(page.getByTestId('persisted-document-body')).toHaveText('Initial document text.Recovered AI edit');
            expect(requests).toBe(3);
            await context.setOffline(false);
            await page.reload();
            await expect(body.locator('h2')).toHaveText('Recovered AI edit', { timeout: 45_000 });
            await info.attach('document-ai-connectivity', { body: JSON.stringify({ offlineRequests: 0, interruptedRequests: 1,
                retryRequests: 2, autoReplay: false, localAcceptWhileOffline: true, survivedReload: true, paidRequests: 0 }), contentType: 'application/json' });
        } finally {
            releaseFirst();
            await context.setOffline(false);
        }
    });

    test('offline editing persists locally through reconnect and reload', async ({ context, page }, info) => {
        const body = page.getByRole('textbox', { name: 'Document body' });
        const scripts = recoveryScripts.get(page) ?? [];
        const keyURL = scripts.find(url => /\/useUserApiKey\.ts(?:\?|$)/.test(url));
        expect(keyURL).toBeTruthy();
        // An in-memory synthetic key makes inference eligible without writing
        // credentials. Every inference response below is local and scripted.
        await page.evaluate(async keyURL => {
            const { useUserApiKey } = await import(keyURL!);
            useUserApiKey().setKey('synthetic-offline-journey-key');
        }, keyURL);
        const inferenceRequests: string[] = [];
        const errors: string[] = [];
        page.on('request', request => {
            if (/\/api\/openrouter\/stream|\/chat\/completions/.test(request.url())) inferenceRequests.push(request.url());
        });
        page.on('console', message => {
            if (message.type() === 'error' && message.text().includes('API call failed')) errors.push(message.text());
        });
        await page.route('**/api/openrouter/stream', route => route.fulfill({
            status: 200, contentType: 'text/event-stream',
            body: 'data: {"choices":[{"delta":{"content":"<next_line> restored suggestion</next_line>"}}]}\n\ndata: [DONE]\n\n',
        }));
        await context.setOffline(true);
        await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
        await body.fill('Offline document recovery marker');
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Offline document recovery marker');
        await page.waitForTimeout(900); // Observe beyond the autocomplete debounce.
        expect(inferenceRequests).toEqual([]);
        expect(errors).toEqual([]);
        await context.setOffline(false);
        await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
        await body.press('End');
        await body.pressSequentially(' online');
        await expect(body.locator('.autocomplete-suggestion')).toContainText('restored suggestion');
        expect(inferenceRequests).toHaveLength(1);
        expect(inferenceRequests[0]).toContain('/api/openrouter/stream');
        await expect(page.getByTestId('persisted-document-body')).toHaveText('Offline document recovery marker online');
        await page.reload();
        await expect(body).toContainText('Offline document recovery marker online', { timeout: 30_000 });
        await info.attach('offline-local-durability', { body: JSON.stringify({ recovered: await body.textContent(), cloudSyncEnabled: false,
            offlineInferenceRequests: 0, reconnectedInferenceRequests: inferenceRequests.length, paidRequests: 0, autocompleteErrors: errors }), contentType: 'application/json' });
    });

    test('two tabs refuse a stale save and preserve both the committed row and unsaved buffer', async ({ context, page }, info) => {
        const other = await context.newPage();
        try {
            await other.goto('/__or3-document-journey-test');
            const otherBody = other.getByRole('textbox', { name: 'Document body' });
            await expect(otherBody).toContainText('Initial document text.', { timeout: 30_000 });
            // Keep the second tab dirty before the first commits. A clean tab
            // legitimately refreshes its baseline from IndexedDB notifications.
            await other.evaluate(() => {
                const original = IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                    if (this.name === 'current_posts') throw new DOMException('Synthetic pending draft', 'QuotaExceededError');
                    return original.apply(this, args);
                };
                (window as unknown as { restoreRecoveryPut: () => void }).restoreRecoveryPut = () => { IDBObjectStore.prototype.put = original; };
            });
            await otherBody.fill('Second tab unsaved content');
            await expect(other.getByRole('button', { name: 'Retry document save', exact: true })).toBeVisible();
            await page.getByRole('textbox', { name: 'Document body' }).fill('First tab committed content');
            await expect(page.getByTestId('persisted-document-body')).toHaveText('First tab committed content');
            await other.evaluate(() => (window as unknown as { restoreRecoveryPut: () => void }).restoreRecoveryPut());
            await expect(other.getByTestId('persisted-document-body')).toHaveText('First tab committed content');
            await expect(otherBody).toContainText('Second tab unsaved content');
            await other.getByRole('button', { name: 'Retry document save', exact: true }).click();
            await expect(other.getByText(/another tab or pane.*original keeps the latest saved version/)).toBeVisible();
            await expect(page.getByTestId('persisted-document-body')).toHaveText('First tab committed content');
            await other.getByRole('button', { name: 'Save local copy and reload', exact: true }).click();
            await expect(otherBody).toContainText('First tab committed content');
            await expect(other.getByText(/Your local edits were saved as/)).toBeVisible();
            await expect(other.getByRole('button', { name: 'Retry document save', exact: true })).toBeHidden();
            await info.attach('two-tab-conflict', { body: JSON.stringify({ saved: await other.getByTestId('persisted-document-body').textContent(), reloaded: await otherBody.textContent() }), contentType: 'application/json' });
        } finally { await other.close(); }
    });
});

test.beforeEach(async ({ page }) => {
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
});

test('document polish: counts words across paragraphs, hard breaks and table cells', async ({ page }, info) => {
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await expect(body).toBeVisible();
    await body.fill('hello\nworld');
    await expect(page.locator('.document-byline')).toContainText('2 words');
    await body.evaluate(element => {
        const editor = (element as HTMLElement & { editor: { commands: { setContent: (html: string) => void } } }).editor;
        editor.commands.setContent('<p>one<br>two</p><table><tbody><tr><td><p>three</p></td><td><p>four</p></td></tr></tbody></table>');
    });
    await expect(page.locator('.document-byline')).toContainText('4 words');
    await page.screenshot({ path: info.outputPath('document-word-count.png') });
});

test('document polish: slash insertion dismisses stale caret positions and still inserts headings', async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await expect(body).toBeVisible();
    await body.fill('/hea');
    await expect(body).toBeFocused();
    await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeHidden();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeVisible();
    await page.getByRole('option', { name: 'Heading 1', exact: true }).click();
    await expect(body).toBeFocused();
    await page.keyboard.type('Section title');
    await expect(body.locator('h1')).toHaveText('Section title');
    await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeHidden();
    expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath('document-slash-heading.png') });
});

for (const width of [1440, 390]) {
    test(`document polish: find across formatting and replace literal text at ${width}px`, async ({ page }, info) => {
        await page.setViewportSize({ width, height: 844 });
        await page.goto('/__or3-document-journey-test');
        const body = page.getByRole('textbox', { name: 'Document body' });
        await expect(body).toBeVisible();
        await body.evaluate(element => {
            const editor = (element as HTMLElement & { editor: { commands: { setContent: (html: string) => void } } }).editor;
            editor.commands.setContent('<p>Find <strong>formatted</strong> text. Find formatted text.</p>');
        });
        if (width < 720) {
            await page.getByRole('button', { name: 'More editor tools', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Find in document' }).click();
        } else {
            await page.getByRole('button', { name: 'Find in document', exact: true }).click();
        }
        await page.getByRole('textbox', { name: 'Find text', exact: true }).fill('Find formatted');
        await expect(page.locator('.find-bar')).toContainText('1 / 2');
        await page.getByRole('textbox', { name: 'Replacement text', exact: true }).fill('<em>literal</em>');
        // Replace acts on the first result even before navigating with Next.
        await page.getByRole('button', { name: 'Replace', exact: true }).click();
        await expect(body).toHaveText('<em>literal</em> text. Find formatted text.');
        await expect(page.locator('.find-bar')).toContainText('1 / 1');
        await page.getByRole('button', { name: 'All', exact: true }).click();
        await expect(body).toHaveText('<em>literal</em> text. <em>literal</em> text.');
        await expect(page.locator('.find-bar')).toContainText('No results');
        await page.getByRole('button', { name: 'Close find', exact: true }).click();
        await expect(page.getByTestId('persisted-document-body')).toHaveText('<em>literal</em> text. <em>literal</em> text.');
        await page.reload();
        await expect(body).toHaveText('<em>literal</em> text. <em>literal</em> text.');
        await page.screenshot({ path: info.outputPath(`document-find-${width}.png`) });
    });
}

for (const deletion of ['soft delete', 'Files Trash'] as const) {
    test(`document polish: ${deletion} disables open replacement and table controls without editor errors`, async ({ page }, info) => {
        const scripts: string[] = [];
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.stack ?? error.message));
        page.on('console', message => {
            if (message.type() === 'error' && message.text().startsWith('[err]')) errors.push(message.text());
        });
        page.on('request', request => scripts.push(request.url()));
        await page.goto('/__or3-document-journey-test');
        const body = page.getByRole('textbox', { name: 'Document body' });
        await expect(body).toBeVisible();
        await body.fill('keep this text');
        await body.evaluate(element => {
            (element as HTMLElement & { editor: { commands: { insertTable: (options: { rows: number; cols: number; withHeaderRow: boolean }) => void } } }).editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: false });
        });
        await expect(page.getByRole('toolbar', { name: 'Table controls' })).toBeVisible();
        await expect(page.getByTestId('persisted-document-body')).toHaveText('keep this text');
        await page.getByRole('button', { name: 'Find in document', exact: true }).click();
        await page.getByRole('textbox', { name: 'Find text', exact: true }).fill('keep');
        await page.getByRole('textbox', { name: 'Replacement text', exact: true }).fill('changed');
        const documentsUrl = scripts.find(url => /\/db\/documents\.ts(?:\?|$)/.test(url));
        expect(documentsUrl).toBeTruthy();
        const clientUrl = scripts.find(url => /\/db\/client\.ts(?:\?|$)/.test(url));
        expect(clientUrl).toBeTruthy();
        async function setTrashed(trashed: boolean) {
            return page.evaluate(async ({ documentsUrl, clientUrl, deletion, trashed }) => {
                const id = localStorage.getItem('or3:e2e:production-document-id')!;
                if (deletion === 'soft delete') {
                    const { softDeleteDocument } = await import(documentsUrl!);
                    await softDeleteDocument(id);
                    return;
                }
                const { getDb } = await import(clientUrl!);
                const { updateWorkspaceFile } = await import(new URL('./workspace-files.ts', documentsUrl!).href);
                const { workspaceRevision } = await import(new URL('../utils/chat/workspace-items.ts', documentsUrl!).href);
                const db = getDb();
                const row = await db.posts.get(id);
                await updateWorkspaceFile({ db, workspaceId: 'local', signal: new AbortController().signal,
                    writable: true, assertCurrent() {} }, id, await workspaceRevision(row), { trashed });
            }, { documentsUrl, clientUrl, deletion, trashed });
        }
        await setTrashed(true);
        await expect(body).toHaveAttribute('contenteditable', 'false');
        await expect(page.getByRole('button', { name: 'Replace', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'All', exact: true })).toBeDisabled();
        await expect(page.getByRole('toolbar', { name: 'Table controls' })).toBeHidden();
        await expect(body).toHaveText('keep this text');
        expect(errors).toEqual([]);
        await page.screenshot({ path: info.outputPath('document-read-only.png') });
        if (deletion === 'Files Trash') {
            await expect(page.getByRole('status').filter({ hasText: 'Restore it from Files Trash' })).toBeVisible();
            await setTrashed(false);
            await expect(body).toHaveAttribute('contenteditable', 'true');
            await expect(page.getByRole('button', { name: 'Replace', exact: true })).toBeEnabled();
            await page.getByRole('button', { name: 'Close find', exact: true }).click();
            await body.fill('keep this text');
            await body.evaluate(element => {
                (element as HTMLElement & { editor: Editor }).editor
                    .chain().focus().setTextSelection({ from: 1, to: 5 }).run();
            });
            await expect(page.locator('.selection-menu')).toBeVisible();
            await page.locator('.selection-menu').getByRole('button', { name: 'Bold', exact: true }).click();
            await expect(body.locator('strong')).toHaveText('keep');
            await expect(page.getByTestId('persisted-document-body')).toHaveText('keep this text');
            await page.screenshot({ path: info.outputPath('document-restored.png') });
        }
        expect(errors).toEqual([]);
        const path = info.outputPath('document-trash-receipt.json');
        await writeFile(path, JSON.stringify({ deletion, errors, readOnlyVerified: true,
            contentPreserved: true, restoredSelectionToolbarVerified: deletion === 'Files Trash' }, null, 2));
        await info.attach('document-trash-receipt', { path, contentType: 'application/json' });
    });
}

test('document quick action edits persist after leaving the fields and reloading', async ({ page }, info) => {
    await page.goto('/__or3-document-journey-test');
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible();
    await page.getByRole('button', { name: 'Document AI settings', exact: true }).click();
    await page.getByRole('button', { name: 'Quick actions', exact: true }).click();
    await page.getByRole('button', { name: 'Add action', exact: true }).click();
    await page.getByRole('textbox', { name: 'Quick action label', exact: true }).fill('Journey quick action');
    await page.getByRole('textbox', { name: 'Quick action label', exact: true }).press('Tab');
    await page.getByRole('textbox', { name: 'Quick action prompt', exact: true }).fill('Preserve the scratch section and summarize it.');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit Journey quick action', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible();
    await page.getByRole('button', { name: 'Document AI settings', exact: true }).click();
    await page.getByRole('button', { name: 'Quick actions', exact: true }).click();
    await page.getByRole('button', { name: 'Edit Journey quick action', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Quick action label', exact: true })).toHaveValue('Journey quick action');
    await expect(page.getByRole('textbox', { name: 'Quick action prompt', exact: true })).toHaveValue('Preserve the scratch section and summarize it.');
    const path = info.outputPath('quick-action-reloaded.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('quick-action-reloaded', { path, contentType: 'image/png' });
});

test('document AI settings share the model picker and keep the phone sheet stable', async ({ page }, info) => {
    const storeURL = page.waitForResponse(response => /\/useModelStore\.ts(?:\?|$)/.test(response.url())).then(response => response.url());
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/__or3-document-journey-test');
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible();
    const trigger = page.getByRole('button', { name: 'Document AI settings', exact: true });
    const settings = page.getByRole('dialog', { name: 'Document AI settings', exact: true });
    await trigger.click();
    await expect(settings).toBeVisible();
    const startingHeight = (await settings.boundingBox())!.height;
    await page.screenshot({ path: info.outputPath('document-settings-mobile.png'), animations: 'disabled' });
    await settings.getByRole('button', { name: 'Document AI model', exact: true }).click();
    const modelSearch = settings.getByRole('textbox', { name: 'Search models', exact: true });
    await expect(modelSearch).toBeVisible();
    // Seed the picker in memory. Legacy localStorage catalogs are ignored.
    const seedPicker = async () => page.evaluate(async url => {
        const { useModelStore } = await import(url);
        const model = (id: string, name: string, supported_parameters: string[]) => ({
            id, canonical_slug: id, name, description: name, context_length: 32000, created: 1,
            default_parameters: null, per_request_limits: {}, supported_voices: null, endpoints: ['/api/v1/chat/completions'],
            links: {}, supported_parameters, top_provider: { context_length: 32000, max_completion_tokens: 8192, is_moderated: false },
            architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' },
        });
        useModelStore().catalog.value = [
            model('fixture/document-tools', 'Document Tools Fixture', ['tools']),
            model('fixture/no-tools', 'No Tools Fixture', []),
        ];
    }, await storeURL);
    await seedPicker();
    await expect(settings.getByText(/Your choice applies to this chat/)).toHaveCount(0);
    await expect(modelSearch).not.toBeFocused();
    await expect(settings.getByRole('button', { name: /No Tools Fixture/ })).toHaveCount(0);
    await modelSearch.fill('Document Tools');
    await settings.getByRole('button', { name: /Document Tools Fixture/ }).first().click();
    await page.screenshot({ path: info.outputPath('document-models-mobile.png'), animations: 'disabled' });
    await settings.getByRole('button', { name: /^Switch to Document Tools Fixture/ }).click();
    await expect(settings.getByRole('button', { name: 'Document AI model', exact: true })).toContainText('Document Tools Fixture');
    await settings.getByRole('button', { name: 'Instructions', exact: true }).click();
    const instructions = settings.getByRole('textbox', { name: 'Document AI system instruction', exact: true });
    await expect(instructions).toBeVisible();
    expect((await settings.boundingBox())?.height).toBeCloseTo(startingHeight, 0);
    await instructions.fill('Keep document settings separate.');
    await settings.getByRole('button', { name: 'Back to Document AI settings', exact: true }).click();
    await settings.getByRole('button', { name: 'Instructions', exact: true }).click();
    await expect(instructions).toHaveValue('Keep document settings separate.');
    await settings.getByRole('button', { name: 'Close Document AI settings', exact: true }).click();
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedPicker();
    await trigger.click();
    await expect(settings.getByRole('button', { name: 'Document AI model', exact: true })).toContainText('Document Tools Fixture');
    await page.screenshot({ path: info.outputPath('document-settings-desktop.png'), animations: 'disabled' });
    await settings.getByRole('button', { name: 'Document AI model', exact: true }).click();
    await settings.getByRole('button', { name: 'Inherit chat default', exact: true }).click();
    await expect(settings.getByRole('button', { name: 'Document AI model', exact: true })).toContainText('Inherit chat default');
});

test('outline navigation positions headings below the toolbar in the document viewport', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await expect(body).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.editor-toolbar')).not.toHaveClass(/editor-toolbar--compact/);
    await body.click();
    await body.press('ControlOrMeta+A');
    await body.evaluate((element) => {
        const clipboardData = new DataTransfer();
        const paragraphs = '<p>Section content with enough space to exercise document scrolling.</p>'.repeat(16);
        clipboardData.setData('text/html', `<h1>Opening section</h1>${paragraphs}<h2>Middle section</h2>${paragraphs}<h2>Final section</h2>${paragraphs}`);
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('persisted-document-body')).toContainText('Final section');

    for (const size of [{ width: 1440, height: 900 }, { width: 800, height: 600 }]) {
        await page.setViewportSize(size);
        if (size.width === 800) {
            await expect(page.getByRole('tree', { name: 'Document heading hierarchy' })).toBeHidden();
        }
        for (const title of ['Final section', 'Opening section', 'Middle section']) {
            if (!await page.getByRole('tree', { name: 'Document heading hierarchy' }).isVisible()) {
                await page.getByRole('button', { name: 'Outline & info', exact: true }).click();
            }
            await page.getByRole('treeitem').filter({ hasText: title }).click();
            const heading = body.getByRole('heading', { name: title, exact: true });
            await expect.poll(() => heading.evaluate(async element => {
                const viewport = element.closest('.editor-scroll')!;
                // Check the settled position, rather than a transient frame
                // while smooth scrolling or inspector reflow passes the target.
                for (let frame = 0; frame < 12; frame++) {
                    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
                    const offset = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
                    if (Math.abs(offset - 24) > 1) return false;
                }
                return true;
            }), { message: `${title} stays aligned at ${size.width}x${size.height}` }).toBe(true);
            await expect(body).toBeFocused();
        }
        const path = info.outputPath(`outline-navigation-${size.width}x${size.height}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('outline-navigation', { path, contentType: 'image/png' });
    }
});

test.skip(
    process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true',
    'Production journeys require OR3_PRODUCTION_JOURNEY_TEST_HARNESS=true'
);

for (const theme of ['blank', 'retro', 'cyberpunk']) {
    test(`${theme} document dialogs retain focus and fit short viewports`, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.context().addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript((value) => { localStorage.setItem('activeTheme', value); localStorage.setItem('theme', 'light'); }, theme);
        await page.route(/(?:openrouter\.ai\/|\/api\/openrouter\/)/, route => route.request().method() === 'POST' ? route.abort() : route.continue());
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/__or3-document-journey-test');
        await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 30_000 });
        if (theme === 'retro') {
            await page.route('**/api.iconify.design/**', route => route.abort());
            await page.getByRole('textbox', { name: 'Document body' }).locator('p').first().dblclick({ position: { x: 20, y: 10 } });
            const editSelection = page.getByRole('button', { name: 'Edit selection with AI' });
            await expect(editSelection).toBeVisible();
            const icon = editSelection.locator('.iconify');
            await expect(icon).toBeVisible();
            await expect(icon).toHaveClass(/pixel/);
            await expect.poll(() => icon.evaluate((element) => {
                const style = getComputedStyle(element);
                return style.maskImage !== 'none' || style.backgroundImage !== 'none';
            })).toBe(true);
        }
        const settings = page.getByRole('button', { name: 'Document AI settings', exact: true });
        await settings.focus();
        await settings.click();
        const dialog = page.getByRole('dialog', { name: 'Document AI settings', exact: true });
        await expect(dialog).toBeVisible();
        for (const size of [{ width: 320, height: 568 }, { width: 390, height: 320 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
            await page.setViewportSize(size);
            if (size.width === 844) {
                await expect(dialog).toBeHidden();
                await settings.click();
                await expect(dialog).toBeVisible();
            }
            const path = info.outputPath(`modal-${theme}-light-${size.width}x${size.height}-document-settings.png`);
            await page.screenshot({ path, animations: 'disabled', scale: 'css' });
            await info.attach('document-settings', { path, contentType: 'image/png' });
            await expect.poll(() => dialog.evaluate(e => {
                const r = e.getBoundingClientRect();
                return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && e.scrollWidth <= e.clientWidth + 1;
            })).toBe(true);
            await expect(dialog.getByRole('button', { name: 'Close Document AI settings', exact: true })).toBeInViewport({ ratio: 1 });
        }
        await page.setViewportSize({ width: 390, height: 320 });
        await expect(dialog).toBeHidden();
        await settings.click();
        await expect(dialog).toBeVisible();
        for (let i = 0; i < 24; i++) {
            await page.keyboard.press('Tab');
            await expect.poll(() => dialog.evaluate(e => {
                const active = document.activeElement;
                if (!active || !e.contains(active)) return false;
                const r = active.getBoundingClientRect();
                return r.top >= -1 && r.bottom <= innerHeight + 1;
            })).toBe(true);
        }
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(settings).toBeFocused();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Initial document text.');
    });
}

test('autosaves the production document editor and restores title and content after reload', async ({
    page,
}) => {
    const inferenceRequests: string[] = [];
    await page.route('**/api/openrouter/stream', route => { inferenceRequests.push(route.request().url()); return route.fulfill({status:401, json:{error:'Sign in required'}}); });
    await page.goto('/__or3-document-journey-test');
    await expect(page.getByTestId('production-document-journey')).toBeVisible({
        timeout: 30_000,
    });

    const title = page.getByRole('textbox', { name: 'Document title' });
    const body = page.getByRole('textbox', { name: 'Document body' });
    await expect(title).toHaveValue('Journey draft', { timeout: 30_000 });
    await expect(body).toContainText('Initial document text.');

    await title.click();
    await title.press('ControlOrMeta+A');
    await title.pressSequentially('Persisted journey title');
    await title.press('Tab');
    await expect(page.getByTestId('persisted-document-title')).toHaveText(
        'Persisted journey title',
        { timeout: 10_000 }
    );
    await body.click();
    await body.press('ControlOrMeta+A');
    await body.pressSequentially('Autosaved browser document body.');
    await expect(page.getByTestId('persisted-document-body')).toHaveText(
        'Autosaved browser document body.',
        { timeout: 10_000 }
    );
    // Guest typing must stay local after the autocomplete debounce settles.
    await page.waitForTimeout(1600);
    expect(inferenceRequests).toEqual([]);
    await page.reload();
    await expect(
        page.getByRole('textbox', { name: 'Document title' })
    ).toHaveValue('Persisted journey title', { timeout: 30_000 });
    await expect(
        page.getByRole('textbox', { name: 'Document body' })
    ).toContainText('Autosaved browser document body.');
});

for (const mode of ['light', 'dark'] as const) test(`blank ${mode} keyboard focus fits sidebar rows, workspace tabs and document actions`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    await context.addCookies([{ name: 'or3_active_theme', value: 'blank', domain: '127.0.0.1', path: '/' }]);
    await page.addInitScript(mode => { localStorage.setItem('activeTheme', 'blank'); localStorage.setItem('theme', mode);
        localStorage.setItem('or3:user-theme-accessibility', JSON.stringify({ version: 1, focusRingWidthPx: mode === 'dark' ? 4 : 2, motion: 'reduced' })); }, mode);
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        return url.hostname === '127.0.0.1' || url.protocol === 'blob:' || url.protocol === 'data:' ? route.continue() : route.abort('blockedbyclient');
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/__or3-chat-journey-test?project=1');
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    await page.goto('/chat');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'blank');
    const evidence: unknown[] = [];
    async function checkFocus(control: Locator, owner = control) {
        await control.scrollIntoViewIfNeeded({ timeout: 10_000 });
        await control.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(control).toBeFocused();
        expect(await control.evaluate(element => element.matches(':focus-visible'))).toBe(true);
        await owner.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))); });
        const result = await owner.evaluate(element => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            const scale = rect.width / (element as HTMLElement).offsetWidth || 1;
            const outside = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) * scale;
            const clipped: string[] = [];
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                const css = getComputedStyle(parent); const box = parent.getBoundingClientRect();
                if (/(hidden|auto|scroll|clip)/.test(css.overflowX) && (rect.left - outside < box.left - 1 || rect.right + outside > box.right + 1)) clipped.push(parent.className + ':x');
                if (/(hidden|auto|scroll|clip)/.test(css.overflowY) && (rect.top - outside < box.top - 1 || rect.bottom + outside > box.bottom + 1)) clipped.push(parent.className + ':y');
            }
            const probe = document.createElement('span'); probe.style.cssText = 'position:fixed;color:var(--md-focus-ring);outline:var(--app-focus-ring-width) solid'; element.append(probe);
            const expected = getComputedStyle(probe); const expectedColor = expected.color; const expectedWidth = expected.outlineWidth; probe.remove();
            return { label: element.getAttribute('aria-label') || element.textContent?.trim().slice(0, 60),
                color: style.outlineColor, expectedColor, expectedWidth, width: style.outlineWidth, offset: style.outlineOffset, line: style.outlineStyle,
                opacity: style.opacity, ring: style.getPropertyValue('--tw-ring-shadow').trim(), clipped,
                beforeOutline: getComputedStyle(element.querySelector(':scope > button') || element, '::before').outlineStyle };
        });
        evidence.push(result);
        expect.soft(result.line, JSON.stringify(result)).toBe('solid');
        expect.soft(result.width, JSON.stringify(result)).toBe(result.expectedWidth);
        expect.soft(parseFloat(result.offset) + parseFloat(result.width), JSON.stringify(result)).toBeLessThanOrEqual(0.01);
        expect.soft(result.color, JSON.stringify(result)).toBe(result.expectedColor);
        expect.soft(result.opacity, JSON.stringify(result)).toBe('1');
        expect.soft(result.clipped, JSON.stringify(result)).toEqual([]);
        expect.soft(result.ring, JSON.stringify(result)).toMatch(/^(0 0 #0000|0 0 rgba\(0, 0, 0, 0\))$/);
        expect.soft(result.beforeOutline, JSON.stringify(result)).toBe('none');
        if (owner !== control) expect(await control.evaluate(element => getComputedStyle(element).outlineStyle)).toBe('none');
    }
    for (const label of ['Chats', 'Documents', 'Projects']) await checkFocus(page.getByRole('button', { name: label, exact: true }));
    const documentButton = page.getByRole('button', { name: 'Open Workspace evidence', exact: true }).first();
    const documentRow = page.locator('.unified-sb-item').filter({ has: documentButton }).first();
    await checkFocus(documentButton, documentRow);
    await checkFocus(documentRow.getByRole('button', { name: 'Actions for Workspace evidence', exact: true }));
    expect(await documentRow.evaluate(element => getComputedStyle(element).outlineStyle)).toBe('none');
    const chatButton = page.getByRole('button', { name: 'Open Saffron project chat', exact: true }).first();
    await checkFocus(chatButton, page.locator('.unified-sb-item').filter({ has: chatButton }).first());
    const projectButton = page.getByRole('button', { name: 'Open project Workspace fixture project', exact: true });
    await checkFocus(projectButton, page.locator('.project-root-toggle').filter({ has: projectButton }));
    await page.screenshot({ path: info.outputPath(`blank-${mode}-sidebar-focus.png`), animations: 'disabled' });
    await page.getByRole('button', { name: 'Projects', exact: true }).click();
    const projectRow = page.getByRole('list', { name: 'Project list', exact: true }).locator('.unified-sb-item').filter({ hasText: 'Workspace fixture project' });
    await checkFocus(projectRow.locator(':scope > button').first(), projectRow);
    await checkFocus(projectRow.getByRole('button', { name: 'Pin project', exact: true }));
    expect(await projectRow.evaluate(element => getComputedStyle(element).outlineStyle)).toBe('none');
    await page.getByRole('region', { name: 'Projects', exact: true }).getByRole('button', { name: 'Home', exact: true }).click();
    await documentButton.click();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 30_000 });
    for (const width of [1440, 1000]) {
        await page.setViewportSize({ width, height: 1000 });
        for (const control of [page.locator('.workspace-tab[aria-selected="true"]'),
            page.getByRole('button', { name: 'New split', exact: true }),
            page.getByRole('button', { name: /^Switch to (light|dark) mode$/ }),
            page.getByRole('combobox', { name: 'Text style', exact: true }).or(page.getByRole('button', { name: /^Text style:/ })),
            page.getByRole('button', { name: /Italic \(/ }),
            page.getByRole('button', { name: 'Outline & info', exact: true })]) await checkFocus(control);
        await page.screenshot({ path: info.outputPath(`blank-${mode}-${width}-toolbar-focus.png`), animations: 'disabled' });
    }
    await writeFile(info.outputPath('keyboard-focus.json'), JSON.stringify(evidence, null, 2));
});

test('checking a task from outside the body preserves focus and the saved caret', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await body.fill('Keep my caret here');
    await body.press('Enter');
    await page.keyboard.type('[ ] A task');
    await body.evaluate(el => (el as HTMLElement & { editor: Editor }).editor.commands.setTextSelection(1));
    const selection = () => body.evaluate(el => (el as HTMLElement & { editor: Editor }).editor.state.selection.from);
    await expect.poll(selection).toBe(1);
    const checkbox = body.getByRole('checkbox');
    await checkbox.focus();
    await checkbox.press('Space');
    await expect(checkbox).toBeChecked();
    await expect(checkbox).toBeFocused();
    await expect.poll(selection).toBe(1);
    await expect(body.locator('li[data-checked="true"]')).toHaveCount(1);
});

test('unfiltered insert menu fits the editor in phone landscape', async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 360 });
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await body.fill('/');
    const list = page.getByRole('listbox', { name: 'Insert block' });
    await expect(list).toBeVisible();
    const menu = await list.boundingBox();
    const pane = await page.locator('.editor-scroll').boundingBox();
    expect(menu!.y).toBeGreaterThanOrEqual(pane!.y - 1);
    expect(menu!.y + menu!.height).toBeLessThanOrEqual(pane!.y + pane!.height + 1);
    await list.getByRole('option', { name: /Code block/ }).click();
    await body.pressSequentially('/bin/sh');
    await expect(body.locator('pre')).toHaveText('/bin/sh');
    await expect(list).toBeHidden();
});

test('opening the docked inspector preserves desktop editor typography and spacing', async ({ page }) => {
    await page.setViewportSize({ width: 980, height: 900 });
    await page.goto('/__or3-document-journey-test');
    const editorRoot = page.locator('.document-editor-root');
    const pane = editorRoot.locator('.editor-scroll');
    const toggle = editorRoot.getByRole('button', { name: 'Outline & info' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(900);
    const desktopStyles = () => pane.evaluate(element => {
        const title = getComputedStyle(element.querySelector('.document-title-field')!);
        const canvas = getComputedStyle(element.querySelector('.document-canvas')!);
        const byline = getComputedStyle(element.querySelector('.document-byline')!);
        const composer = getComputedStyle(element.querySelector('.ai-composer-dock')!);
        return { title: title.fontSize, canvas: canvas.paddingTop, byline: byline.marginBottom, composer: composer.bottom };
    });
    const bottomGap = await pane.evaluate(element => {
        const dock = element.querySelector('.ai-composer-dock')!;
        return element.getBoundingClientRect().bottom - dock.getBoundingClientRect().bottom
            - parseFloat(getComputedStyle(dock).bottom);
    });
    expect(Math.abs(bottomGap)).toBeLessThan(2);
    const before = await desktopStyles();
    await toggle.click();
    await expect(editorRoot.getByLabel('Document inspector')).toBeVisible();
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeLessThan(719);
    await expect.poll(desktopStyles).toEqual(before);
});

test.describe('touch document controls', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test('table rail scrolls from buttons in both directions without editing cells', async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Native touch drags use the Chromium input protocol.');
        await page.goto('/__or3-document-journey-test');
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.fill('');
        await body.evaluate(element => {
            const { editor } = element as HTMLElement & { editor: Editor };
            editor.commands.setContent('<table><tr><th>The room was empty but the lamp was still lit.</th><th>Next</th><th>LongUnbrokenHeaderText</th></tr><tr><td>LongUnbrokenBodyText</td><td>B</td><td>C</td></tr></table>');
        });
        await body.locator('th').first().tap();
        const rail = page.getByRole('toolbar', { name: 'Table controls' });
        await expect(rail).toHaveCSS('overflow-x', 'auto');
        const cells = body.locator('th, td');
        await expect(cells).toHaveCount(6);
        expect(await cells.evaluateAll(items => items.every(cell => cell.scrollWidth <= cell.clientWidth + 1))).toBe(true);

        const input = await page.context().newCDPSession(page);
        async function swipe(direction: -1 | 1) {
            const start = await rail.evaluate((bar, direction) => {
                const bounds = bar.getBoundingClientRect();
                const button = [...bar.querySelectorAll('button')].map(b => b.getBoundingClientRect())
                    .find(rect => {
                        const center = rect.left + rect.width / 2;
                        const inset = direction < 0 ? bounds.right - center : center - bounds.left;
                        return inset > 20 && inset < 160;
                    });
                if (!button) throw Error('No visible button to swipe from');
                return { x: button.x + button.width / 2, y: button.y + button.height / 2 };
            }, direction);
            for (let i = 0; i <= 10; i++) {
                await input.send('Input.dispatchTouchEvent', {
                    type: i ? 'touchMove' : 'touchStart',
                    touchPoints: [{ x: start.x + direction * i * 15, y: start.y }],
                });
            }
            const offset = await rail.evaluate(el => el.scrollLeft);
            await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            return offset;
        }
        expect(await swipe(-1)).toBeGreaterThan(50);
        const before = await rail.evaluate(el => el.scrollLeft);
        expect(await swipe(1)).toBeLessThan(before - 30);
        await expect(cells).toHaveCount(6);
        await rail.getByRole('button', { name: 'Row below' }).tap();
        await expect(body.locator('tr')).toHaveCount(3);
    });

    test('find controls fit phone and narrow desktop panes without truncation', async ({ page }) => {
        await page.goto('/__or3-document-journey-test');
        await page.getByRole('button', { name: 'More editor tools' }).click();
        await page.getByRole('menuitem', { name: 'Find in document' }).click();
        const search = page.locator('.find-bar');
        await expect(search).toBeVisible();
        for (const width of [390, 320, 720, 1200]) {
            if (width === 320) await page.setViewportSize({ width: 1280, height: 844 });
            await page.locator('.document-editor-root').evaluate((el, width) => {
                el.style.width = width + 'px';
            }, width);
            await expect.poll(() => search.evaluate(bar => {
                const bounds = bar.getBoundingClientRect();
                return [...bar.querySelectorAll('input, button, button span, .find-status')].every(el => {
                    const rect = el.getBoundingClientRect();
                    return rect.left >= bounds.left && rect.right <= bounds.right && el.scrollWidth <= el.clientWidth + 1;
                }) && bar.scrollWidth <= bar.clientWidth;
            })).toBe(true);
        }
    });

    test('keeps the caret visible after consecutive phone pane shrinks', async ({ page }) => {
        await page.goto('/__or3-document-journey-test');
        const body = page.getByRole('textbox', { name: 'Document body' });
        await expect(body).toBeVisible();
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const original = await body.evaluate(async element => {
            const { editor } = element as HTMLElement & { editor: Editor };
            const pane = element.closest<HTMLElement>('.editor-scroll')!;
            const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            editor.commands.setContent(Array.from({ length: 40 }, (_, index) => `<p>Line ${index + 1}</p>`).join(''));
            pane.style.height = '690px';
            await frame();
            await frame();
            const upper = pane.getBoundingClientRect().top;
            const line = Array.from(element.querySelectorAll('p')).find(node => node.getBoundingClientRect().top > upper + 480)!;
            editor.commands.setTextSelection(editor.view.posAtDOM(line, 0) + 1);
            editor.view.dom.focus({ preventScroll: true });
            pane.scrollTop = 0;
            await frame();
            const bottom = editor.view.coordsAtPos(editor.state.selection.head).bottom - pane.getBoundingClientRect().top;
            const before = { bottom, height: pane.clientHeight };
            pane.style.height = `${Math.floor(bottom) - 30}px`;
            await frame();
            await frame();
            pane.style.height = `${Math.floor(bottom) - 110}px`;
            return before;
        });
        expect(original.bottom).toBeLessThan(original.height);
        await expect(body).toBeFocused();
        await expect.poll(() => body.evaluate(element => {
            const { editor } = element as HTMLElement & { editor: Editor };
            const pane = element.closest('.editor-scroll')!;
            return editor.view.coordsAtPos(editor.state.selection.head).bottom <= pane.getBoundingClientRect().bottom;
        })).toBe(true);
    });

    test('tapping a task while reading keeps the document body unfocused', async ({ page }) => {
        await page.goto('/__or3-document-journey-test');
        const body = page.getByRole('textbox', { name: 'Document body' });
        await body.fill('');
        await body.pressSequentially('[ ] Pack lunch');
        await body.blur();
        const checkbox = body.getByRole('checkbox');
        await checkbox.tap();
        await expect(checkbox).toBeChecked();
        await expect(body).not.toBeFocused();
        await expect(body.locator('li[data-checked="true"]')).toHaveCount(1);
    });
});

test('plain text paste replaces a formatted selection and can be undone and redone', async ({ page, context }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/__or3-document-journey-test');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await body.fill('Keep these words');
    await body.evaluate(el => {
        const { editor } = el as HTMLElement & { editor: Editor };
        const from = 'Keep these '.length + 1;
        editor.commands.setTextSelection({ from, to: from + 'words'.length });
    });
    const bold = page.locator('.selection-menu').getByRole('button', { name: 'Bold', exact: true });
    await bold.click();
    await expect(bold).toHaveAttribute('aria-pressed', 'true');
    await expect(body.locator('strong')).toHaveText('words');
    await page.evaluate(() => navigator.clipboard.writeText('notes'));
    await body.press('ControlOrMeta+v');
    await expect(body).toHaveText('Keep these notes');
    await body.press('ControlOrMeta+z');
    await expect(body).toHaveText('Keep these words');
    await body.press('ControlOrMeta+Shift+z');
    await expect(body).toHaveText('Keep these notes');
});
