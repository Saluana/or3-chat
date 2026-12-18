import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';
import {
    fixtureRows,
    networkRules,
    observe,
    recordRequests,
    runProfiles,
    summarize,
    workspaceStep,
} from './seeded-load.browser.mjs';

const origin = 'http://127.0.0.1:31415';

test('both profiles use separate sequential servers and preserve standalone sample order', async (t) => {
    t.mock.method(console, 'error', () => {});
    const profiles = ['loopback', 'broadband'];
    const config = { entry: 'index.mjs', profiles, runs: 3, values: { early: true, warm: true, resources: true } };
    const lifetimes = [];
    let active = false;
    const withServer = async (entry, run) => {
        assert.equal(entry, config.entry);
        assert.equal(active, false);
        active = true;
        const calls = [];
        lifetimes.push(calls);
        await run({ version: () => 'test', calls }, origin);
        active = false;
    };
    const measure = async (browser, url, profile, kind, _, warm, resources) => {
        browser.calls.push(profile);
        return { url, kind, warm, resources };
    };
    const result = await runProfiles(config, withServer, measure);
    assert.equal(active, false);
    assert.deepEqual(lifetimes, profiles.map((profile) => Array(18).fill(profile)));
    const standalone = [];
    for (const profile of profiles) {
        const single = await runProfiles({ ...config, profiles: [profile] }, withServer, measure);
        standalone.push(...single.samples);
    }
    assert.deepEqual(result, { entry: config.entry, chromium: 'test', samples: standalone });
    assert.deepEqual(result.samples[7].landing, { url: origin, kind: 'landing', warm: true, resources: true });
});

test('measurement errors retain partial results and a failing exit code across profiles', async (t) => {
    t.mock.method(console, 'error', () => {});
    const exitCode = process.exitCode;
    t.after(() => {
        process.exitCode = exitCode;
    });
    const result = await runProfiles(
        { entry: 'index.mjs', profiles: ['loopback', 'broadband'], runs: 1, values: {} },
        (_, run) => run({ version: () => 'test' }, origin),
        async (_, url, profile, kind) => {
            if (profile === 'loopback' && kind === 'home') throw Object.assign(new Error('failed'), { partial: {} });
            return { profile };
        },
    );
    assert.deepEqual(result.samples[0].home, { error: 'failed', partial: {} });
    assert.deepEqual(result.samples[1].home, { profile: 'broadband' });
    assert.equal(process.exitCode, 1);
});

test('only the selected loopback server can receive browser HTTP traffic', () => {
    const blocked = (url) => networkRules(origin).find((rule) => new URLPattern(rule.urlPattern).test(url))?.block;
    assert.equal(blocked(origin + '/chat?test=1'), false);
    assert.equal(blocked(origin + '/api/auth/session'), false);
    for (const url of [
        origin + '/api/openrouter/models',
        'http://127.0.0.1:31416/',
        'http://localhost/',
        'https://example.test/',
        'http://192.0.2.1:3000/',
        'ws://127.0.0.1:31415/',
        'wss://example.test/',
    ]) {
        assert.equal(blocked(url), true, url);
    }
});

test('seed waits for the exact upgraded database and ready history and checks every key after commit', async (t) => {
    globalThis.window = {};
    globalThis.indexedDB = new IDBFactory();
    t.after(() => {
        delete globalThis.window;
        delete globalThis.indexedDB;
    });
    const rows = fixtureRows();
    const stores = Object.keys(rows);
    const name = 'or3-db-bench';
    const target = { name, stores, rows };
    const open = (name, version, upgrade) =>
        new Promise((resolve, reject) => {
            const request = indexedDB.open(name, version);
            request.onupgradeneeded = () => upgrade(request.result);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    const create = (db) => {
        for (const key of stores) db.createObjectStore(key, { keyPath: key === 'current_file_meta' ? 'hash' : 'id' });
        db.createObjectStore('current_sync_state', { keyPath: 'id' }).put({ id: 'sync_history', phase: 'resetting' });
    };
    (await open(name + '-other', 1, create)).close();
    window.__OR3_APP_INIT_FIRED__ = true;
    assert.equal(await workspaceStep(target), false);
    assert.equal((await indexedDB.databases()).length, 1);
    (await open(name, 1, (db) => db.createObjectStore('threads'))).close();
    assert.equal(await workspaceStep(target), false);
    assert.ok(window.__seedStatus.missing.includes('current_threads'));
    const db = await open(name, 2, create);
    assert.equal(await workspaceStep(target), false);
    assert.equal(window.__seedStatus.phase, 'resetting');
    db.transaction('current_sync_state', 'readwrite')
        .objectStore('current_sync_state')
        .put({ id: 'sync_history', phase: 'ready', historyIncarnation: null });
    assert.equal(await workspaceStep(target), false);
    assert.equal(window.__seedStatus.bound, false);
    db.transaction('current_sync_state', 'readwrite')
        .objectStore('current_sync_state')
        .put({ id: 'sync_history', phase: 'ready', historyIncarnation: 'bench-history' });
    window.__OR3_APP_INIT_FIRED__ = false;
    assert.equal(await workspaceStep(target), false);
    window.__OR3_APP_INIT_FIRED__ = true;
    const verify = { ...target, verify: true };
    assert.equal(await workspaceStep(verify), false);
    assert.equal(await workspaceStep(target), true);
    assert.equal(await workspaceStep(verify), true);
    const tx = db.transaction(stores);
    const counts = stores.map((key) => tx.objectStore(key).count());
    await new Promise((resolve) => {
        tx.oncomplete = resolve;
    });
    assert.deepEqual(
        counts.map((request) => request.result),
        [60, 10, 45, 30],
    );
    db.transaction('current_posts', 'readwrite').objectStore('current_posts').delete('bench-file-29');
    assert.equal(await workspaceStep(verify), false);
    db.close();
});

test('readiness includes cache hits and in-flight starts, excludes later transfers and strips queries', () => {
    const cdp = new EventEmitter();
    const requests = recordRequests(cdp, origin);
    function resource(path, start, end, bytes, cached = false) {
        const requestId = String(requests.size);
        cdp.emit('Network.requestWillBeSent', { requestId, request: { url: origin + path }, timestamp: start });
        if (cached) cdp.emit('Network.requestServedFromCache', { requestId });
        cdp.emit('Network.loadingFinished', { requestId, timestamp: end, encodedDataLength: bytes });
    }
    resource('/prime.js', 9, 10.01, 999);
    resource('/bundle.js?v=private', 10.01, 10.2, 420);
    resource('/cached.mjs', 10.02, 10.1, 0, true);
    resource('/in-flight.js', 10.1, 10.6, 500);
    resource('/late.js', 10.6, 10.7, 700);
    resource('/api/auth/session', 10.1, 10.2, 50);
    resource('/api/basic-auth/refresh?silent=1', 10.2, 10.3, 25);
    resource('/api/workspaces/home-media/widget', 10.3, 10.4, 100);
    resource('/or3/home-widget-frame?v=private', 10.4, 10.5, 200);
    const result = summarize(requests.values(), 10, 500, true);
    assert.equal(result.jsRequests, 3);
    assert.equal(result.jsTransferBytes, 420);
    assert.equal(result.jsCached, 1);
    assert.equal(result.jsInFlight, 1);
    assert.equal(result.authCalls, 2);
    assert.equal(result.sessionApiCalls, 1);
    assert.equal(result.refreshCalls, 1);
    assert.equal(result.homeMediaRequests, 1);
    assert.equal(result.frameRequests, 1);
    assert.equal(result.homeMediaSuccessfulResponses, 0);
    assert.equal(result.frameSuccessfulResponses, 0);
    assert.equal(result.totalTransferBytes, 795);
    assert.equal(JSON.stringify(result).includes('private'), false);
    assert.equal(summarize(requests.values(), 10, 500, false).resources, undefined);
});

test('widget starts include cancellations but only successful transfers completed by readiness count as responses', () => {
    const cdp = new EventEmitter();
    const requests = recordRequests(cdp, origin);
    function transfer(path, status, end, failed = false) {
        const requestId = String(requests.size);
        cdp.emit('Network.requestWillBeSent', { requestId, request: { url: origin + path }, timestamp: 10.1 });
        cdp.emit('Network.responseReceived', { requestId, response: { status }, timestamp: 10.2 });
        cdp.emit(failed ? 'Network.loadingFailed' : 'Network.loadingFinished', { requestId, timestamp: end });
    }
    const frame = '/or3/home-widget-frame?v=private';
    const media = '/api/workspaces/home-media/widget';
    transfer(frame, 200, 10.3, true);
    transfer(frame, 200, 10.5);
    transfer(media, 200, 10.4);
    transfer(media, 206, 10.5);
    transfer(media, 429, 10.4);
    transfer(media, 200, 10.6);
    const result = summarize(requests.values(), 10, 500, false);
    assert.equal(result.frameRequests, 2);
    assert.equal(result.frameSuccessfulResponses, 1);
    assert.equal(result.homeMediaRequests, 4);
    assert.equal(result.homeMediaSuccessfulResponses, 2);
});

test('widget readiness requires all nine rendered frames together, independent of transport', () => {
    const window = {};
    let now = 1;
    let poll;
    const visible = {
        textContent: 'Bench Project 1',
        checkVisibility: () => true,
        offsetWidth: 10,
        offsetHeight: 10,
        getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 10, right: 10 }),
    };
    const titlesById = {};
    const tiles = Array.from({ length: 9 }, (_, i) => {
        titlesById[i] = 'Widget ' + i;
        const frame = { ...visible, hasAttribute: (name) => name === 'srcdoc' && i < 5 };
        const widget = { dataset: { widgetReady: 'true' }, querySelector: () => frame };
        return {
            ...visible,
            dataset: { block: String(i) },
            querySelector(selector) {
                if (selector === '[data-widget-loading]') return now === 1 ? visible : null;
                if (now === 1 || (now === 2 && i === 8) || (now === 3 && i === 0)) return null;
                return widget;
            },
        };
    });
    runInNewContext(`(${observe})({titlesById})`, {
        window,
        top: window,
        titlesById,
        innerWidth: 1280,
        innerHeight: 800,
        document: {
            addEventListener() {},
            querySelectorAll: (selector) => (selector.startsWith('.home-grid-tile') ? tiles : [visible]),
        },
        requestAnimationFrame: (callback) => {
            poll = callback;
        },
        performance: { now: () => now },
    });
    const sample = window.__loadSample;
    poll();
    assert.equal(Object.keys(sample.skeletons).length, 9);
    assert.equal(sample.sidebarFirstItem, 'Bench Project 1');
    now = 2;
    poll();
    now = 3;
    poll();
    assert.equal(sample.widget9ReadyMs, undefined);
    now = 4;
    poll();
    assert.equal(sample.widget9ReadyMs, 4);
    assert.equal(sample.widgetFrameCount, 9);
    assert.equal(sample.srcdocFrameCount, 5);
});
