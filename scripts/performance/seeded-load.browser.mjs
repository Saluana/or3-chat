// node scripts/performance/seeded-load.browser.mjs --checkout . --runs 3 --profile broadband --out results.json
// --samples DIR saves first-run screenshots. --early adds a separate single-click sign-in probe.
// --warm adds independently primed reloads. --resources includes per-request timings (no queries).
// Requires a local basic-auth + SQLite + FS production build. Never point at a live server.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

function options() {
    const { values } = parseArgs({
        options: {
            checkout: {
                type: 'string',
                default: resolve(import.meta.dirname, '../..'),
            },
            profile: { type: 'string', default: 'broadband' },
            runs: { type: 'string', default: '1' },
            out: { type: 'string' },
            samples: { type: 'string' },
            early: { type: 'boolean' },
            warm: { type: 'boolean' },
            resources: { type: 'boolean' },
        },
    });
    const runs = Number(values.runs);
    if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Expected --runs positive integer');
    if (!['broadband', 'loopback', 'both'].includes(values.profile))
        throw new Error('Expected --profile broadband|loopback|both');
    const profiles = values.profile === 'both' ? ['loopback', 'broadband'] : [values.profile];
    const entry = resolve(values.checkout, '.output/server/index.mjs');
    if (!existsSync(entry)) throw new Error('Missing production build: ' + entry);

    return { values, runs, profiles, entry };
}

async function reservePort() {
    const server = createServer();
    await new Promise((res, rej) => {
        server.once('error', rej);
        server.listen(0, '127.0.0.1', res);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise((res, rej) => server.close((e) => (e ? rej(e) : res())));
    return port;
}

function make9WidgetsPayload(workspaceId) {
    const uploads = [];
    const blocks = [];
    const titles = [
        'Daily Launch Checklist',
        'Sprint Countdown',
        'Live Ops Clock',
        'Release Readiness',
        'Team Standup Tasks',
        'Deploy Gate Checks',
        'Incident Runbook',
        'Weekly Goals',
        'Metrics Quick Card',
    ];
    for (let i = 0; i < 9; i++) {
        const assetId = randomUUID();
        const title = titles[i];
        const html =
            `<style>.w{padding:10px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 18%,transparent)}.h{font-weight:700;margin:0 0 6px;font-size:14px}.meta{font-size:12px;opacity:.75;margin-bottom:8px}.row{display:flex;gap:6px;flex-wrap:wrap}</style>` +
            `<div class="w"><p class="h" data-field="heading"></p><p class="meta">Updated <span data-date></span> · <span data-clock></span></p>` +
            `<div class="row"><button data-check="step_a_${i}">Step A ${i + 1}</button><button data-check="step_b_${i}" data-daily>Daily ${i + 1}</button></div></div>`;
        uploads.push({
            id: assetId,
            data: 'data:text/plain;base64,' + Buffer.from(html).toString('base64'),
        });
        blocks.push({
            id: randomUUID(),
            kind: 'generated',
            assetId,
            title,
            fields: [
                {
                    key: 'heading',
                    type: 'text',
                    value: `${title} #${i + 1}`,
                    label: 'Heading',
                },
            ],
            action: { label: `Open ${title}`, prompt: `Update {{heading}}` },
        });
    }
    // Home accepts at most five uploads per revision.
    const rows = (count) =>
        Array.from({ length: Math.ceil(count / 3) }, (_, r) => ({
            id: `row-${r}`,
            columns: 3,
            cells: blocks.slice(r * 3, Math.min(count, r * 3 + 3)).map((block, c) => ({
                id: `cell-${r}-${c}`,
                span: 1,
                blocks: [block],
            })),
        }));
    return [
        {
            workspaceId,
            revision: 0,
            layout: { version: 1, rows: rows(5) },
            uploads: uploads.slice(0, 5),
        },
        {
            workspaceId,
            revision: 1,
            layout: { version: 1, rows: rows(9) },
            uploads: uploads.slice(5),
        },
    ];
}

async function applyNetworkProfile(cdp, profile) {
    if (profile === 'broadband') {
        await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 40, // 40ms RTT (typical home/office broadband / cloud server)
            downloadThroughput: (25 * 1024 * 1024) / 8, // 25 Mbps
            uploadThroughput: (10 * 1024 * 1024) / 8, // 10 Mbps
        });
    }
}

export function fixtureRows() {
    const threads = [],
        projects = [],
        posts = [],
        files = [];
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 60; i++) {
        threads.push({
            id: `bench-thread-${String(i).padStart(3, '0')}`,
            title: `Bench Conversation ${i + 1}`,
            created_at: now - i * 3600,
            updated_at: now - i * 1800,
            last_message_at: now - i * 1800,
            status: 'ready',
            deleted: false,
            pinned: i < 2,
            clock: 1,
            forked: false,
        });
    }
    for (let i = 0; i < 10; i++) {
        projects.push({
            id: `bench-proj-${String(i).padStart(2, '0')}`,
            chat_ids: [`bench-thread-${String(i).padStart(3, '0')}`],
            name: `Bench Project ${i + 1}`,
            description: `Project ${i + 1}`,
            data: JSON.stringify([
                {
                    id: `bench-thread-${String(i).padStart(3, '0')}`,
                    kind: 'chat',
                    name: `Bench Conversation ${i + 1}`,
                },
            ]),
            created_at: now - i * 7200,
            updated_at: now - i * 3600,
            deleted: false,
            clock: 1,
        });
    }
    for (let i = 0; i < 15; i++) {
        const updatedAt = now - i * 2500;
        const title = `Bench Document ${i + 1}`;
        const id = `bench-doc-${String(i).padStart(2, '0')}`;
        posts.push({
            id,
            postType: 'doc',
            title,
            content: JSON.stringify({
                type: 'doc',
                content: [
                    {
                        type: 'paragraph',
                        content: [{ type: 'text', text: `Document body ${i + 1}` }],
                    },
                ],
            }),
            created_at: now - i * 5000,
            updated_at: updatedAt,
            deleted: false,
            clock: 1,
            meta: JSON.stringify({
                'or3.workspace-item': { version: 1, trashed_at: null },
            }),
            explorer_item_key: ['active', 'document', updatedAt, title, id, '', 'full', 1],
        });
    }
    for (let i = 0; i < 30; i++) {
        const hash = (i + 1).toString(16).padStart(64, 'a');
        const updatedAt = now - i * 2000;
        const title = `report-${i + 1}.txt`;
        const id = `bench-file-${String(i).padStart(2, '0')}`;
        posts.push({
            id,
            postType: 'or3:file',
            title,
            content: `Bench file content ${i + 1}`,
            file_hashes: JSON.stringify([hash]),
            created_at: now - i * 4000,
            updated_at: updatedAt,
            deleted: false,
            clock: 1,
            meta: JSON.stringify({
                'or3.workspace-item': {
                    version: 1,
                    trashed_at: null,
                    text: { coverage: 'full', indexed_bytes: 24 },
                },
            }),
            explorer_item_key: ['active', 'file', updatedAt, title, id, hash, 'full', 1],
        });
        files.push({
            hash,
            name: title,
            mime_type: 'text/plain',
            kind: 'text',
            size_bytes: 1024 * (i + 1),
            ref_count: 1,
            created_at: now - i * 4000,
            updated_at: updatedAt,
            deleted: false,
            clock: 1,
        });
    }
    return {
        current_threads: threads,
        current_projects: projects,
        current_posts: posts,
        current_file_meta: files,
    };
}

// This function runs in the seed document. Never create a missing DB, seed
// a legacy namespace, or race the initial sync snapshot replacing local rows.
export async function workspaceStep({ name, stores, rows, verify }) {
    if (!window.__OR3_APP_INIT_FIRED__) return false;
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return false;
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onupgradeneeded = () => request.transaction.abort();
        request.onerror = () => (request.error.name === 'AbortError' ? resolve(null) : reject(request.error));
        request.onsuccess = () => resolve(request.result);
    });
    if (!db) return false;
    try {
        const scope = [...stores, 'current_sync_state'];
        const missing = scope.filter((key) => !db.objectStoreNames.contains(key));
        window.__seedStatus = { version: db.version, missing };
        if (missing.length) return false;
        const tx = db.transaction(scope, rows && !verify ? 'readwrite' : 'readonly');
        return await new Promise((resolve, reject) => {
            let ready = false;
            tx.onabort = () => reject(tx.error ?? new Error('Seed transaction aborted'));
            tx.oncomplete = () => resolve(ready);
            const history = tx.objectStore('current_sync_state').get('sync_history');
            history.onsuccess = () => {
                window.__seedStatus.phase = history.result?.phase;
                // A newly created database can be ready before its first sync.
                window.__seedStatus.bound = history.result?.historyIncarnation != null;
                if (history.result?.phase !== 'ready' || !window.__seedStatus.bound) return;
                ready = true;
                if (!rows) return;
                for (const key of stores) {
                    const store = tx.objectStore(key);
                    for (const row of rows[key]) {
                        if (!verify) store.put(row);
                        else {
                            const read = store.getKey(row[store.keyPath]);
                            read.onsuccess = () => {
                                if (read.result === undefined) ready = false;
                            };
                        }
                    }
                }
            };
        });
    } finally {
        db.close();
    }
}

async function seedIndexedDbData(page, workspaceId) {
    const rows = fixtureRows();
    const target = { name: 'or3-db-' + workspaceId, stores: Object.keys(rows) };
    const wait = async (step, data) => {
        try {
            await page.waitForFunction(workspaceStep, data, {
                polling: 150,
                timeout: 45000,
            });
        } catch (cause) {
            const state = await page.evaluate(() => window.__seedStatus);
            throw new Error(`Workspace ${step} failed: ${JSON.stringify(state ?? 'waiting for app/database')}`, {
                cause,
            });
        }
    };
    await wait('boot', target);
    await page.locator('[data-testid="sidebar-inner"]').waitFor({ state: 'visible' });
    // Let initial snapshot work settle in the unmeasured document only.
    await delay(600);
    await wait('write', { ...target, rows });
    await wait('readback', { ...target, rows, verify: true });
}

async function register(context, baseUrl) {
    const headers = { origin: baseUrl, 'x-or3-cloud-intent': 'mutation' };
    const password = 'Bench1!' + randomUUID();
    const post = async (path, data) => {
        const response = await context.request.post(baseUrl + path, {
            data,
            headers,
            maxRedirects: 0,
        });
        if (!response.ok()) throw new Error(path + ' returned ' + response.status());
    };
    await post('/api/basic-auth/register', {
        email: randomUUID() + '@example.test',
        password,
        confirmPassword: password,
    });
    const session = await context.request.get(baseUrl + '/api/auth/session', {
        maxRedirects: 0,
    });
    if (!session.ok()) throw new Error('Session returned ' + session.status());
    const current = await session.json();
    if (current.workspaceItemCapability !== 'v1') throw new Error('Files requires workspaceItemCapability v1');
    const workspaceId = current.session?.workspace?.id;
    if (!workspaceId) throw new Error('Missing registered workspace');
    const payloads = make9WidgetsPayload(workspaceId);
    for (const payload of payloads) await post('/api/workspaces/home', payload);
    const blocks = payloads[1].layout.rows.flatMap((row) => row.cells.map((cell) => cell.blocks[0]));
    return { workspaceId, titlesById: Object.fromEntries(blocks.map((block) => [block.id, block.title])) };
}

function startServer(dataDir, port, entry) {
    // Nitro and its fetch clients must not connect to external services.
    const guard = `
        import { Socket } from 'node:net';
        const connect = Socket.prototype.connect;
        Socket.prototype.connect = function (...args) {
            const options = Array.isArray(args[0]) ? args[0][0] : args[0];
            if (options?.host !== '127.0.0.1' || Number(options.port) !== ${port})
                throw new Error('Benchmark blocked outbound connection');
            return connect.apply(this, args);
        };
    `;
    return spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(guard), entry], {
        cwd: dataDir,
        env: {
            HOME: dataDir,
            TMPDIR: dataDir,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(port),
            NITRO_HOST: '127.0.0.1',
            NITRO_PORT: String(port),
            SSR_AUTH_ENABLED: 'true',
            AUTH_PROVIDER: 'basic-auth',
            OR3_AUTH_PROVIDER: 'basic-auth',
            OR3_AUTH_LOCK_PAGE_ENABLED: 'true',
            OR3_AUTH_LOCK_PAGE_ADAPTER: 'default',
            OR3_GUEST_ACCESS_ENABLED: 'false',
            DISABLE_RATE_LIMIT: '1',
            OR3_AUTH_REGISTRATION_MODE: 'open',
            OR3_AUTH_AUTO_PROVISION: 'true',
            OR3_AUTH_INVITE_TOKEN_SECRET: randomUUID() + randomUUID(),
            OR3_SYNC_ENABLED: 'true',
            OR3_CLOUD_SYNC_ENABLED: 'true',
            OR3_SYNC_PROVIDER: 'sqlite',
            OR3_SQLITE_DB_PATH: join(dataDir, 'sync.sqlite'),
            OR3_STORAGE_ENABLED: 'true',
            OR3_CLOUD_STORAGE_ENABLED: 'true',
            OR3_STORAGE_PROVIDER: 'fs',
            NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
            OR3_STORAGE_FS_ROOT: join(dataDir, 'storage'),
            OR3_STORAGE_FS_TOKEN_SECRET: randomUUID() + randomUUID(),
            OR3_BACKGROUND_STREAMING_ENABLED: 'false',
            OR3_BASIC_AUTH_DB_PATH: join(dataDir, 'auth.sqlite'),
            OR3_BASIC_AUTH_JWT_SECRET: randomUUID() + randomUUID(),
            OR3_BASIC_AUTH_REFRESH_SECRET: randomUUID() + randomUUID(),
            OR3_ADMIN_DATA_DIR: join(dataDir, 'admin'),
            OR3_ADMIN_USERNAME: 'bench-admin',
            OR3_ADMIN_PASSWORD: 'Bench1!' + randomUUID(),
            OR3_PLUGIN_RUNTIME_V2_ENABLED: 'true',
            OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true',
            NUXT_SECRETS_PROVIDER: '',
            OPENROUTER_API_KEY: '',
        },
        stdio: 'ignore',
    });
}

// Runs before application scripts. Playwright only drives the clicks and collects
// results. Each timestamp comes from the document's clock, including SSR frames.
export function observe({ titlesById, early }) {
    if (window !== top) return;
    const m = (window.__loadSample = {});
    const rendered = (el) =>
        el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        el.offsetWidth > 0 &&
        el.offsetHeight > 0;
    function visible(el) {
        if (!rendered(el)) return false;
        const box = el.getBoundingClientRect();
        return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
    }
    const first = (selector) => [...document.querySelectorAll(selector)].find(visible);
    const frame = (check) => {
        function poll() {
            if (!check(performance.now())) requestAnimationFrame(poll);
        }
        requestAnimationFrame(poll);
    };

    if (!titlesById) {
        frame((now) => {
            const signIn = first('button.lock-page-sign-in');
            if (!signIn || !first('.lock-page-auth input[type=email]') || !first('.lock-page-continue')) return;
            m.loginVisibleMs = now;
            if (early) {
                const box = signIn.getBoundingClientRect();
                m.clickPoint = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
            }
            return true;
        });
        if (early)
            document.addEventListener(
                'click',
                (event) => {
                    const button = event.target.closest?.('button.lock-page-sign-in');
                    if (!event.isTrusted || !button) {
                        m.error = 'First click missed the sign-in button';
                        return;
                    }
                    m.clickedSsrForm = !!button.closest('[data-or3-ssr-auth-form]');
                    m.signInClickMs = performance.now();
                    frame((time) => {
                        if (!first('[role=dialog] input[type=password]')) return;
                        m.signInDialogMs = time - m.signInClickMs;
                        return true;
                    });
                },
                { capture: true, once: true },
            );
        return;
    }

    const titles = Object.values(titlesById);
    const slots = (m.slots = {}),
        skeletons = (m.skeletons = {}),
        ready = (m.ready = {});
    frame((now) => {
        if (!m.sidebarFirstItemMs) {
            // Match the visible title itself, independent of the surrounding
            // button's accessible label and which sidebar theme hosts it.
            const rows = document.querySelectorAll(
                '.unified-sb-item .sb-btn-title, [data-project-shortcut] .project-label',
            );
            for (const row of rows) {
                const title = row.textContent.trim();
                if (/^Bench (Conversation|Project|Document) [0-9]+$/.test(title) && visible(row)) {
                    m.sidebarFirstItemMs = now;
                    m.sidebarFirstItem = title;
                    break;
                }
            }
        }
        const frames = new Map();
        // The async loading component can appear before .home-design.
        // Count all laid-out grid rows, including those below the fold.
        for (const tile of document.querySelectorAll('.home-grid-tile[data-block]')) {
            const widget = tile.querySelector('.home-design');
            const title = titlesById[tile.dataset.block] ?? widget?.getAttribute('aria-label');
            if (!titles.includes(title) || !rendered(tile)) continue;
            slots[title] ??= now;
            if (rendered(tile.querySelector('[data-widget-loading]'))) skeletons[title] ??= now;
            if (widget?.dataset.widgetReady !== 'true') continue;
            const iframe = widget.querySelector('iframe');
            if (!iframe) m.error = 'Widget failed: ' + title;
            else if (rendered(iframe)) {
                ready[title] ??= now;
                frames.set(title, iframe);
            }
        }
        if (frames.size === titles.length && !m.widget9ReadyMs) {
            m.widget9ReadyMs = now;
            m.widgetFrameCount = frames.size;
            m.srcdocFrameCount = [...frames.values()].filter((el) => el.hasAttribute('srcdoc')).length;
        }
        return m.error || (m.sidebarFirstItemMs && m.widget9ReadyMs);
    });

    for (const [id, metric, target] of [
        ['sidebar-files', 'filesPaneReadyMs', '.files-rows .files-name-button[aria-label="Open report-1.txt"]'],
        [
            'sidebar-plugin-library',
            'pluginLibraryNavMs',
            '.plugin-library-list :is(.plugin-library-row, .plugin-library-empty)',
        ],
    ]) {
        document.addEventListener(
            'click',
            (event) => {
                if (!event.target.closest?.('#btn-page-' + id)) return;
                const start = performance.now();
                if (first(target)) {
                    m.error = metric + ' already visible before click';
                    return;
                }
                frame((time) => {
                    const row = first(target);
                    if (!row || !row.textContent.trim()) return;
                    if (id === 'sidebar-plugin-library') {
                        m.emptyLibrary = row.matches('.plugin-library-empty');
                        m.pluginLibraryText = row.textContent.trim();
                    } else m.filesFirstItem = row.textContent.trim();
                    m[metric] = time - start;
                    return true;
                });
            },
            true,
        );
    }
}

async function collect(page, key) {
    try {
        await page.waitForFunction((key) => window.__loadSample?.error || window.__loadSample?.[key] > 0, key, {
            timeout: key === 'sidebarFirstItemMs' ? 10000 : 45000,
        });
    } catch (cause) {
        const partial = await page.evaluate(() => window.__loadSample);
        throw new Error('Missing ' + key + ' at ' + new URL(page.url()).pathname + ': ' + JSON.stringify(partial), {
            cause,
        });
    }
    const sample = await page.evaluate(() => window.__loadSample);
    if (sample.error) throw new Error(sample.error);
    return sample;
}

// DevTools Network timestamps and Performance.NavigationStart share Chromium's
// monotonic clock. Count starts through readiness, but charge bytes only for
// requests completed by then. In-flight transfers are reported separately.
export function recordRequests(cdp, origin) {
    const requests = new Map();
    cdp.on('Network.requestWillBeSent', ({ requestId, request, type, timestamp }) => {
        const url = new URL(request.url);
        if (url.origin !== origin || !url.protocol.startsWith('http')) return;
        requests.set(requestId, { path: url.pathname, type, start: timestamp });
    });
    cdp.on('Network.requestServedFromCache', ({ requestId }) => {
        const row = requests.get(requestId);
        if (row) row.cached = true;
    });
    cdp.on('Network.responseReceived', ({ requestId, response, type, timestamp }) => {
        const row = requests.get(requestId);
        if (!row) return;
        row.type = type;
        row.status = response.status;
        row.response = timestamp;
        row.cached ||= response.fromDiskCache;
    });
    cdp.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) => {
        const row = requests.get(requestId);
        if (row) Object.assign(row, { end: timestamp, bytes: encodedDataLength });
    });
    cdp.on('Network.loadingFailed', ({ requestId, timestamp }) => {
        const row = requests.get(requestId);
        if (row) Object.assign(row, { end: timestamp, failed: true });
    });
    return requests;
}

export function summarize(requests, navigationStart, readyMs, details) {
    const elapsed = (time) => (time - navigationStart) * 1000;
    const resources = [];
    for (const row of requests) {
        const startMs = elapsed(row.start);
        if (startMs < 0 || startMs > readyMs) continue;
        const endMs = row.end === undefined ? null : elapsed(row.end);
        const finished = endMs !== null && endMs <= readyMs;
        resources.push({
            path: row.path,
            type: row.type,
            startMs,
            responseMs: row.response !== undefined && elapsed(row.response) <= readyMs ? elapsed(row.response) : null,
            endMs: finished ? endMs : null,
            transferBytes: finished ? (row.bytes ?? 0) : 0,
            cached: !!row.cached,
            status: row.status,
            failed: finished && !!row.failed,
        });
    }
    const js = resources.filter((r) => r.type === 'Script' || /\.m?js$/i.test(r.path));
    const media = resources.filter((r) => r.path.startsWith('/api/workspaces/home-media/'));
    const frames = resources.filter((r) => r.path === '/or3/home-widget-frame');
    // A frame navigation can be canceled even after its 200 headers arrive.
    const successful = (r) => r.endMs !== null && !r.failed && r.status >= 200 && r.status < 300;
    const bytes = (rows) => rows.reduce((sum, row) => sum + row.transferBytes, 0);
    const count = (path) => resources.filter((r) => r.path === path).length;
    return {
        readyMs,
        totalRequests: resources.length,
        totalTransferBytes: bytes(resources),
        inFlight: resources.filter((r) => r.endMs === null).length,
        jsRequests: js.length,
        jsTransferBytes: bytes(js),
        jsCached: js.filter((r) => r.cached).length,
        jsInFlight: js.filter((r) => r.endMs === null).length,
        authCalls: resources.filter((r) => /^\/api\/(?:basic-)?auth\//.test(r.path)).length,
        sessionApiCalls: count('/api/auth/session'),
        refreshCalls: count('/api/basic-auth/refresh'),
        homeMediaRequests: media.length,
        frameRequests: frames.length,
        homeMediaSuccessfulResponses: media.filter(successful).length,
        frameSuccessfulResponses: frames.filter(successful).length,
        ...(details && { resources }),
    };
}

// Unlike request interception, these filters leave Chromium's HTTP cache
// operational. The process-wide proxy also covers workers and child targets.
export function networkRules(baseUrl) {
    return [
        { urlPattern: baseUrl + '/api/openrouter/*', block: true },
        { urlPattern: baseUrl + '/*', block: false },
        ...['http', 'https', 'ws', 'wss'].map((scheme) => ({ urlPattern: scheme + '://*:*/*', block: true })),
    ];
}

async function localPage(context, baseUrl) {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urlPatterns: networkRules(baseUrl) });
    return { page, cdp };
}

async function measure(browser, baseUrl, profile, kind, sampleDir, warm, details) {
    const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: 'block',
    });
    try {
        const home = kind === 'home';
        const { page, cdp } = await localPage(context, baseUrl);
        const fixture = home ? await register(context, baseUrl) : null;
        const titlesById = fixture?.titlesById;
        if (home) {
            await page.goto(baseUrl + '/chat', { waitUntil: 'domcontentloaded' });
            await seedIndexedDbData(page, fixture.workspaceId);
            // Preserve the authenticated tab's workspace/session storage and
            // unload the seed document before clearing the HTTP cache.
            await page.goto('about:blank');
        }
        await cdp.send('Performance.enable');
        await cdp.send('Network.clearBrowserCache');
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: !warm });
        const url = baseUrl + (home ? '/chat' : '/welcome');
        if (warm) {
            // Prime the identical page, without navigating away to Files or
            // Plugins and persisting their state before the measured reload.
            await page.goto(url, { waitUntil: 'load' });
            await page.waitForFunction(
                (home) =>
                    window.__OR3_APP_INIT_FIRED__ &&
                    (home
                        ? document.querySelectorAll('.home-design[data-widget-ready=true] iframe').length === 9
                        : document.querySelector('button.lock-page-sign-in') !== null),
                home,
                { timeout: 45000 },
            );
        }
        await applyNetworkProfile(cdp, profile);
        const requests = recordRequests(cdp, baseUrl);
        await page.addInitScript(observe, { titlesById, early: kind === 'early' });
        const snapshot = (name) =>
            sampleDir &&
            page.screenshot({
                path: join(sampleDir, profile + (warm ? '-warm-' : '-') + name + '.png'),
            });
        if (warm) await page.reload({ waitUntil: 'commit' });
        else await page.goto(url, { waitUntil: 'commit' });
        const network = async (readyMs) => {
            const { metrics } = await cdp.send('Performance.getMetrics');
            const start = metrics.find((metric) => metric.name === 'NavigationStart')?.value;
            if (!start) throw new Error('Missing navigation clock');
            return summarize(requests.values(), start, readyMs, details);
        };
        if (!home) {
            let sample = await collect(page, 'loginVisibleMs');
            if (kind === 'early') {
                // One trusted mouse click at the first observed coordinates.
                // Do not wait for hydration, retry, or relocate the button.
                await page.mouse.click(sample.clickPoint.x, sample.clickPoint.y);
                sample = await collect(page, 'signInDialogMs');
            }
            sample.network = await network(
                kind === 'early' ? sample.signInClickMs + sample.signInDialogMs : sample.loginVisibleMs,
            );
            await snapshot(kind);
            return sample;
        }
        const verifySeed = () => {
            const rows = fixtureRows();
            return page.evaluate(workspaceStep, {
                name: 'or3-db-' + fixture.workspaceId,
                stores: Object.keys(rows),
                rows,
                verify: true,
            });
        };
        let initial;
        try {
            await collect(page, 'widget9ReadyMs');
            const dismiss = page.getByRole('button', { name: 'Dismiss welcome' });
            if (await dismiss.isVisible()) await dismiss.click();
            initial = await collect(page, 'sidebarFirstItemMs');
        } catch (cause) {
            if (sampleDir) await snapshot('home-failure').catch(() => {});
            const intact = await verifySeed();
            const state = await page.evaluate(() => ({
                seed: window.__seedStatus,
                sidebar: !!document.querySelector('[data-testid="sidebar-inner"]'),
                home: !!document.querySelector('.sidebar-home-page'),
                matches: document.querySelectorAll('[aria-label*="Bench "]').length,
                items: document.querySelectorAll('.unified-sb-item, [data-project-shortcut]').length,
            }));
            const partial = await page.evaluate(() => window.__loadSample);
            const error = new Error(cause.message + ' ' + JSON.stringify({ intact, ...state }), { cause });
            if (partial?.widget9ReadyMs) error.partial = { ...partial, network: await network(partial.widget9ReadyMs) };
            throw error;
        }
        const critical = await network(Math.max(initial.sidebarFirstItemMs, initial.widget9ReadyMs));
        await snapshot('home');
        await page.locator('#btn-page-sidebar-files').click();
        await collect(page, 'filesPaneReadyMs');
        await snapshot('files');
        await page.locator('#btn-page-sidebar-plugin-library').click();
        const sample = await collect(page, 'pluginLibraryNavMs');
        await snapshot('plugins');
        if (!(await verifySeed())) throw new Error('Seeded workspace incomplete after navigation');
        const { slots, skeletons, ready } = sample;
        const sorted = Object.values(ready).sort((a, b) => a - b);
        return {
            ...sample,
            network: critical,
            widgetAll9SlotsMs: Math.max(...Object.values(slots)),
            widgetAll9SkeletonsMs: Object.keys(skeletons).length === 9 ? Math.max(...Object.values(skeletons)) : null,
            widgetAll9IndicatorMs: Math.max(
                ...Object.values(titlesById).map((title) => skeletons[title] ?? ready[title]),
            ),
            widget1ReadyMs: sorted[0],
            widget3ReadyMs: sorted[2],
            widget6ReadyMs: sorted[5],
        };
    } finally {
        await context.close();
    }
}

async function withProfileServer(entry, run) {
    const port = await reservePort();
    const baseUrl = 'http://127.0.0.1:' + port;
    const dir = mkdtempSync(join(tmpdir(), 'or3-seeded-load-'));
    let server, closed, browser;
    try {
        server = startServer(dir, port, entry);
        closed = new Promise((resolve) => server.once('close', resolve));
        await once(server, 'spawn');
        const deadline = Date.now() + 45000;
        while (true) {
            if (server.exitCode !== null || server.signalCode) throw new Error('Nitro exited: ' + server.exitCode);
            if (Date.now() > deadline) throw new Error('Nitro startup timeout');
            // Avoid ambient proxy configuration, redirects and credentials.
            const status = await new Promise((resolve) => {
                get(baseUrl + '/welcome', { agent: false, signal: AbortSignal.timeout(5000) }, (response) => {
                    response.on('error', () => resolve(null));
                    response.on('end', () => resolve(response.statusCode));
                    response.resume();
                }).on('error', () => resolve(null));
            });
            if (status !== null) {
                if (status !== 200) throw new Error('Welcome returned ' + status);
                break;
            }
            await delay(150);
        }
        browser = await chromium.launch({
            env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' },
            // A non-routable proxy also covers literal IPs and child frames.
            // Subtract Chromium's implicit loopback exemption before allowing
            // just Nitro. Playwright HTTP routes would disable the HTTP cache.
            args: [
                '--disable-background-networking',
                '--disable-quic',
                '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                '--proxy-server=http://127.0.0.1:1',
                '--proxy-bypass-list=<-loopback>;127.0.0.1:' + port,
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            ],
        });
        await run(browser, baseUrl);
    } finally {
        if (server?.exitCode === null && !server.signalCode) server.kill('SIGKILL');
        await closed;
        try {
            await browser?.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
}

export async function runProfiles(
    { values, runs, profiles, entry },
    withServer = withProfileServer,
    measurePage = measure,
) {
    if (values.samples) mkdirSync(values.samples, { recursive: true });
    const samples = [];
    let chromiumVersion;
    for (const profile of profiles) {
        // Keep Nitro's rate windows and data local to one profile, as in a standalone run.
        await withServer(entry, async (browser, baseUrl) => {
            chromiumVersion ??= browser.version();
            for (let run = 1; run <= runs; run++) {
                for (const warm of values.warm ? [false, true] : [false]) {
                    const sample = { profile, run, cache: warm ? 'warm' : 'cold' };
                    samples.push(sample);
                    for (const kind of values.early ? ['landing', 'home', 'early'] : ['landing', 'home']) {
                        console.error(profile, run, sample.cache, kind);
                        try {
                            sample[kind] = await measurePage(
                                browser,
                                baseUrl,
                                profile,
                                kind,
                                run === 1 && values.samples,
                                warm,
                                values.resources,
                            );
                        } catch (error) {
                            sample[kind] = { error: error.message, partial: error.partial };
                            console.error(error);
                            process.exitCode = 1;
                        }
                    }
                }
            }
        });
    }
    return { entry, chromium: chromiumVersion, samples };
}

async function main() {
    const config = options();
    const result = await runProfiles(config);
    const json = JSON.stringify(result, null, 2);
    console.log(json);
    if (config.values.out) {
        mkdirSync(resolve(config.values.out, '..'), { recursive: true });
        writeFileSync(config.values.out, json + '\n');
    }
}

if (import.meta.main) await main();
