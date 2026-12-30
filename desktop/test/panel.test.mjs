/**
 * Leaving the panel while a server switch is under way. The app's real native code, bridge and screens in an off-screen
 * WKWebView, with pretend servers on this Mac. Needs macOS, Xcode's command line tools and `bun install`, no app build.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const src = join(here, '../src');
let work;

/** What these screens show but this test doesn't need. */
const STUBS = {
    '~/composables/agents/agentTransport': "export const agentClientKind = () => 'desktop';",
    '~/composables/useIcon': "import { ref } from 'vue'; export const useIcon = () => ref('');",
    '~/components/lock-page/LockPageShell.vue': "import { h } from 'vue'; export default { setup: (_, { slots }) => () => h('div', slots.default?.()) };",
    './DesktopAgentsPage.vue': "import { h } from 'vue'; export default { render: () => h('div') };",
    './useLocalChats': "import { ref } from 'vue'; export const useLocalChats = () => ref(false);",
};
async function bundle(outfile) {
    const load = createRequire(join(root, 'package.json'));
    const sfc = load('@vue/compiler-sfc');
    await load('esbuild').build({
        entryPoints: [join(here, 'panel.page.js')], outfile, bundle: true, format: 'iife', logLevel: 'error', nodePaths: [join(root, 'node_modules')],
        define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
        plugins: [{
            name: 'app',
            setup(build) {
                build.onResolve({ filter: /^[~.]/ }, ({ path, resolveDir }) => {
                    if (resolveDir.includes('node_modules')) return;
                    if (STUBS[path]) return { path, namespace: 'stub' };
                    if (path.endsWith('.css')) return { path, namespace: 'empty' };
                    const file = path.startsWith('~/') ? join(root, 'app', path.slice(2)) : join(resolveDir, path);
                    return { path: extname(file) ? file : existsSync(file + '.ts') ? file + '.ts' : join(file, 'index.ts') };
                });
                build.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: STUBS[path], resolveDir: root }));
                build.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '' }));
                build.onLoad({ filter: /\.vue$/ }, ({ path }) => {
                    const { descriptor } = sfc.parse(readFileSync(path, 'utf8'), { filename: path });
                    return { contents: sfc.compileScript(descriptor, { id: 'x', inlineTemplate: true }).content, loader: 'ts', resolveDir: dirname(path) };
                });
            },
        }],
    });
}
async function listen(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

function compile() {
    const cc = (...args) => execFileSync('xcrun', ['clang', '-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=14.0', '-DOR3_CHECK', ...args], { stdio: 'inherit' });
    // The saved settings are the test's own, so nothing lands in this Mac's preferences.
    cc('-Dpreferences=savedPreferences', '-c', join(src, 'server.m'), '-o', join(work, 'server.o'));
    cc(join(here, 'panel.m'), join(src, 'finder.m'), join(src, 'workspace.m'), join(work, 'server.o'), '-o', join(work, 'panel'),
        ...['Quartz', 'Carbon', 'AppKit', 'WebKit', 'AuthenticationServices', 'LocalAuthentication', 'ServiceManagement', 'UserNotifications'].flatMap((name) => ['-framework', name]));
}

/** Starts the app's window for one test in panel.page.js. Without a name it lists them. */
async function run(name = '') {
    const servers = [], states = new Map();
    const account = name.startsWith('account: ');
    const answer = (state, response) => state.fail ? response.writeHead(503).end()
        : response.setHeader('content-type', 'application/json').end(JSON.stringify({ or3: true, name: 'Pretend', accounts: account, appSignIn: account, agents: true }));
    const pretend = async () => {
        const state = { waiting: [], hold: false, fail: false };
        const { server, origin } = await listen((request, response) => {
            if (request.url !== '/api/server-info') return response.setHeader('content-type', 'text/html').end('<!doctype html><title>OR3</title>');
            if (state.hold) state.waiting.push(response);
            else answer(state, response);
        });
        servers.push(server);
        states.set(origin, state);
        return origin;
    };
    const [A, B, C] = [await pretend(), await pretend(), await pretend()];
    const ports = [];
    if (name === 'choose a local server at login') {
        ports.push(new URL(B).port, new URL(C).port);
        const invalid = await listen((req, res) => res.end(JSON.stringify({ or3: 1, status: 'ok', timestamp: 'today', uptime: 1 })));
        const redirect = await listen((req, res) => res.writeHead(302, { location: B + '/api/server-info' }).end());
        const silent = await listen(() => {});
        for (const { server } of [invalid, redirect, silent]) {
            servers.push(server);
            ports.push(server.address().port);
        }
    }
    const control = await listen((request, response) => {
        const [what, origin] = request.url.slice(1).split('?');
        const state = states.get(origin);
        const waiting = state.waiting.length;
        if (what === 'hold') state.hold = true;
        if (what === 'fail') state.fail = true;
        if (what === 'open' || what === 'fail') state.hold = false;
        if (what !== 'hold' && what !== 'waiting') state.waiting.splice(0).forEach((one) => answer(state, one));
        response.setHeader('access-control-allow-origin', '*').end(String(waiting));
    });
    servers.push(control.server);
    const data = join(work, 'data');
    mkdirSync(data);
    try {
        const { stdout } = await promisify(execFile)(join(work, 'panel'), [], {
            timeout: 40_000,
            env: {
                HOME: work, PATH: '/usr/bin:/bin', OR3_AGENT_DATA_DIR: data, OR3_CHECK_OFF_SCREEN: '1', OR3_CHECK_SITE: '1',
                SITE: A, PORTS: JSON.stringify(ports.map(Number)), PAGE: join(work, 'page.js'), BRIDGE: join(src, 'bridge.js'), TEST: JSON.stringify({ name, A, B, C, control: control.origin }),
            },
        });
        return stdout.trim().replaceAll(A, 'A').replaceAll(B, 'B').replaceAll(C, 'C');
    } finally {
        for (const server of servers) { server.closeAllConnections(); server.close(); }
        rmSync(data, { recursive: true, force: true });
    }
}

test('leaving the panel during a server switch', { skip: process.platform !== 'darwin' && 'Needs macOS' }, async (t) => {
    work = mkdtempSync('/private/tmp/or3-panel-');
    try {
        compile();
        await bundle(join(work, 'page.js'));
        for (const name of JSON.parse(await run())) await t.test(name, async () => assert.equal(await run(name), 'ok'));
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
});
