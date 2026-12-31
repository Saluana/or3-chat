// Runs in the panel's own page: the app's real screens over the real bridge. panel.test.mjs builds and starts it.
import { createApp, h } from 'vue';
import { createRouter, createWebHistory, RouterView } from 'vue-router';
import DesktopScreen from '~/features/desktop/DesktopScreen.vue';

const { name, A, B, C, control } = window.__test;
const act = (step) => webkit.messageHandlers.test.postMessage(step);
const state = () => act('state');
/** Whether a server answers `/api/server-info`: `hold` it, let the `next` through, `fail` or `open`. Returns how many wait. */
const server = async (what, origin) => (await fetch(`${control}/${what}?${origin}`)).json();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const find = (name) => document.querySelector(`[data-${name}]`);
async function until(check, what) {
    for (let i = 0; i < (name.startsWith('packaged: ') ? 850 : 300); i++) {
        const found = await check();
        if (found) return found;
        await wait(20);
    }
    throw Error(`Timed out waiting for ${what} at ${location.hash}: ${document.body.innerText}`);
}
function same(got, wanted, what) {
    if (JSON.stringify(got) !== JSON.stringify(wanted)) throw Error(`${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`);
}
async function click(name) {
    const button = await until(() => find(name), name);
    if (button.disabled) throw Error(`${name} is disabled`);
    button.click();
    await wait(50);
}
async function type(origin) {
    const input = await until(() => document.querySelector('input[type="url"]:enabled'), 'the address');
    input.value = origin;
    input.dispatchEvent(new Event('input'));
    await until(() => find('continue')?.disabled === false, 'Continue to accept the address');
    await click('continue');
}
const asked = (origin) => until(() => server('waiting', origin), 'the question');

/** Settings, Switch server, an address, Continue, and the server says nothing yet. */
async function checking(origin = B) {
    await server('hold', origin);
    await click('switch-server');
    await type(origin);
    await asked(origin);
}
/** The same, one step further: the app itself now asks again before it signs in. */
async function signingIn(origin = B) {
    await checking(origin);
    await server('next', origin);
    await until(() => find('cancel-sign-in'), 'signing in');
    await asked(origin);
}
async function inBrowser() {
    await signingIn();
    await server('open', B);
    return new URL(await until(async () => (await state()).browser, 'the browser'));
}
const returned = (url) => act(`return or3-mac://signed-in?code=${'c'.repeat(43)}&state=${url.searchParams.get('state')}`);

/** Starts connecting OpenRouter. The result lets the browser come back, and gives the code. */
async function openRouter() {
    const code = window.__OR3_DESKTOP__.openRouter({ challenge: 'h'.repeat(43), state: 'a'.repeat(32) });
    await until(async () => (await state()).browser.startsWith('https://openrouter.ai/'), 'OpenRouter');
    return async () => {
        await act(`return or3-mac://openrouter?code=good&state=${'a'.repeat(32)}`);
        return Promise.race([code, wait(2000)]);
    };
}

const signIns = async () => (await state()).sent.filter((one) => one.startsWith('signIn'));
/** Nothing late took over, and nothing is asked again. */
async function stillA(wanted) {
    await server('open', B);
    await wait(500);
    const now = await state();
    same([now.origin, now.saved, now.front], [A, A, 'workspace'], 'server, saved server and view');
    same(await signIns(), wanted, 'sign-ins');
}
/** Opening the panel again finds it ready to use and quiet. */
async function ready() {
    await act('screen settings');
    await until(async () => (await state()).front === 'panel', 'the panel');
    await click('switch-server');
    const input = await until(() => document.querySelector('input'), 'the address');
    same([input.disabled, find('cancel-sign-in'), document.querySelector('[role=alert]')], [false, null, null], 'the form');
}
async function reaches(origin) {
    // During recovery the origin already matches while the offline screen is still up.
    const now = await until(async () => {
        const current = await state();
        return current.origin === origin && current.front === 'workspace' && current;
    }, `the workspace at ${origin}`);
    same(now.saved, origin, 'the saved server');
}

async function createLocal() {
    await click('forget-server');
    await click('own-server');
    same(await window.__OR3_DESKTOP__.localServer(), 'absent', 'fresh installation');
    await click('start-local-server');
}

const tests = {};
for (const [how, leave] of [['a click beside the panel', 'beside'], ['View → server name', 'view'], ['Open OR3 in the menu bar', 'open']]) {
    tests[`${how} stops a check`] = async () => {
        await checking();
        same(await act(leave), true, how);
        await ready();
        await act(leave);
        await stillA([]);
    };
    tests[`${how} stops a sign-in`] = async () => {
        await signingIn();
        same(await act(leave), true, how);
        await ready();
        await act(leave);
        await stillA([`signIn ${B}`]);
    };
}
for (const button of ['back', 'workspace', 'cancel-sign-in']) {
    tests[`OpenRouter stays connected when ${button} stops a pending server switch`] = async () => {
        const code = await openRouter();
        await signingIn();
        await click(button);
        same(await code(), 'good', 'OpenRouter code');
        await server('open', B);
        await wait(500);
        const now = await state();
        same([now.origin, now.saved], [A, A], 'server and saved server');
    };
}
Object.assign(tests, {
    'packaged: sign in to the staged SQLite server': async () => {
        // An existing selection opens the server’s own login screen, bypassing the first-run picker.
        await click('switch-server');
        await until(() => find('start-local-server'), 'local setup on Switch server');
        same((await state()).saved, A, 'previous workspace retained until the switch');
        await click('start-local-server');
        await until(() => act('access-cookie'), 'the Basic Auth session');
        const loaded = async () => (await state()).loaded && (await state()).path === '/';
        await until(loaded, 'the workspace');
        same(await act('sign-out'), 200, 'sign out');
        await until(async () => !(await act('access-cookie')), 'cleared cookies');
        await act('crash-local');
        await click('try-server');
        await until(loaded, 'the signed-out workspace');
        same(await act('access-cookie'), false, 'resume leaves the person signed out');
        await act('page-sign-in');
        await until(() => act('access-cookie'), 'the requested new session');
        await until(loaded, 'the signed-in workspace');
        await act('screen settings');
        await click('server-actions');
        await click('forget-server');
        await until(async () => !(await state()).saved, 'workspace removal');
    },
    'local: open the picker from View with a workspace already selected': async () => {
        same(await act('switch-menu'), true, 'View menu action');
        await until(() => find('start-local-server'), 'local setup from the menu');
        same((await state()).saved, A, 'saved workspace');
        await click('start-local-server');
        await until(async () => (await state()).signedIn, 'signed-in cookie');
        same((await window.__OR3_DESKTOP__.server()).managedLocal, true, 'managed local workspace');
        same((await window.__OR3_DESKTOP__.server()).workspaceAgents, true, 'managed server enables workspace chats');
        same(await window.__OR3_DESKTOP__.manageLocalServer('stop'), 'cancelled', 'hidden settings cannot stop the server');
    },
    'local: sign in, recover from a crash and keep data on Remove': async () => {
        await createLocal();
        await until(async () => (await state()).signedIn, 'signed-in cookie');
        const saved = (await state()).saved;
        same(saved.startsWith('https://127.0.0.1:'), true, 'managed address');
        same((await window.__OR3_DESKTOP__.server()).managedLocal, true, 'on this Mac');
        same(await window.__OR3_DESKTOP__.localServer(), 'running', 'process started');
        await act('crash-local');
        await click('try-server');
        await reaches(saved);
        await until(async () => (await state()).path === '/', 'resume without automatic owner sign-in');
        await act('screen settings');
        await click('server-actions');
        await click('forget-server');
        await until(async () => (await state()).stopped, 'EOF');
        same((await state()).manifest, true, 'retained installation');
        const stale = await window.__OR3_DESKTOP__.server({ action: 'signIn', address: saved });
        same(stale.problem, 'unreachable', 'a typed address cannot reuse trust after shutdown');
        await click('own-server');
        await until(() => find('start-local-server')?.textContent.trim() === 'Start local server', 'restart button');
    },
    'local: wrong certificate cannot open the workspace': async () => {
        await createLocal();
        await until(async () => (await state()).stopped, 'rejected and stopped');
        same((await state()).saved, '', 'no saved workspace');
        same((await state()).signedIn, false, 'no credentials');
    },
    'local: replaced certificate after preflight never receives the handoff': async () => {
        await createLocal();
        await until(() => find('try-server'), 'offline after certificate replacement');
        same((await state()).signedIn, false, 'no credentials');
    },
    'local: cancel stops the pending child': async () => {
        await createLocal();
        await until(async () => (await state()).manifest, 'process startup');
        await click('cancel-sign-in');
        await until(async () => (await state()).stopped, 'cancelled process');
        same((await state()).saved, '', 'no saved workspace');
    },
    'choose a local server at login': async () => {
        await click('forget-server');
        await click('own-server');
        await until(() => find('local-server'), 'local servers');
        const rows = [...document.querySelectorAll('[data-local-server]')];
        same(rows.map(row => row.textContent.trim()), [B, C].sort().map(url => new URL(url).host), 'only OR3 servers');
        same((await state()).saved, '', 'no automatic choice');
        rows[1].click();
        await reaches([B, C].sort()[1]);
    },
    'account: Back stops the browser sign-in started by this screen': async () => {
        const url = await inBrowser();
        await click('back');
        await returned(url);
        await wait(500);
        const now = await state();
        same([now.origin, now.saved, now.front], [A, A, 'panel'], 'server, saved server and view');
        same(now.returnWaits, true, 'nobody listens for the browser');
    },
    'account: a click beside the panel ends the browser sign-in': async () => {
        const url = await inBrowser();
        await act('beside');
        await returned(url);
        await stillA([`signIn ${B}`]);
        same((await state()).returnWaits, true, 'nobody listens for the browser');
        await ready();
    },
    'a sign-in sent just before the panel closed is refused': async () => {
        // The check has answered and the page is about to ask for more.
        await act('beside');
        const answer = await window.__OR3_DESKTOP__.server({ action: 'signIn', address: B });
        same([answer.origin, answer.problem], [B, 'cancelled'], 'the answer');
        await stillA([`signIn ${B}`]);
    },
    'leaving asks nothing about linked devices afterwards': async () => {
        await act('hold-devices');
        await signingIn();
        await server('open', B);
        await until(async () => (await state()).devicesWait, 'the devices');
        await act('beside');
        await act('answer-devices');
        await stillA([`signIn ${B}`]);
        same((await state()).questions, 0, 'questions');
    },
    'a second switch wins, and the first one’s late answer changes nothing': async () => {
        await checking();
        await act('beside');
        await ready();
        await server('hold', C);
        await type(C);
        await asked(C);
        await server('open', B);
        await wait(300);
        same([find('continue').disabled, await signIns()], [true, []], 'still checking the second');
        await server('open', C);
        await reaches(C);
        await wait(300);
        same([(await state()).origin, await signIns()], [C, [`signIn ${C}`]], 'the second server');
    },
    'a second switch wins over a sign-in that was left': async () => {
        await signingIn();
        await act('view');
        await ready();
        await server('hold', C);
        await type(C);
        await asked(C);
        await server('open', B);
        await wait(300);
        await server('open', C);
        await reaches(C);
        await wait(300);
        same([(await state()).origin, await signIns()], [C, [`signIn ${B}`, `signIn ${C}`]], 'the second server');
    },
    'control: a switch that nobody leaves finishes': async () => {
        await checking();
        await server('open', B);
        await reaches(B);
        same(await signIns(), [`signIn ${B}`], 'sign-ins');
    },
    'account: control: a browser sign-in finishes': async () => {
        await returned(await inBrowser());
        await reaches(B);
        await until(async () => (await state()).path === '/desktop/finish', 'the page that finishes it');
    },
    'control: Cancel stops a sign-in': async () => {
        await signingIn();
        await click('cancel-sign-in');
        await server('open', B);
        await wait(500);
        same([(await state()).origin, (await state()).front], [A, 'panel'], 'server and view');
    },
    'control: a failed check still says why': async () => {
        await checking();
        await server('fail', B);
        const alert = await until(() => document.querySelector('[role=alert]'), 'the problem');
        same([alert.textContent.startsWith('Can’t reach'), await signIns()], [true, []], 'the problem');
    },
    'control: a new workspace behind the panel stops nothing': async () => {
        await checking();
        await act('rebuild server');
        await until(async () => (await state()).front === 'panel', 'the panel');
        await server('open', B);
        await reaches(B);
    },
    'control: connecting OpenRouter goes on when the panel closes': async () => {
        const code = await openRouter();
        await act('beside');
        same(await code(), 'good', 'the code');
        await stillA([]);
    },
    'OpenRouter goes on when closing the panel stops a switch that has not opened the browser': async () => {
        const code = await openRouter();
        await signingIn();
        await act('beside');
        await wait(200);
        same(await code(), 'good', 'the code');
        await stillA([`signIn ${B}`]);
    },
    'account: control: signing in from the server’s page goes on when the panel closes': async () => {
        await act('page-sign-in');
        const url = new URL(await until(async () => (await state()).browser, 'the browser'));
        await act('beside');
        await act('view');
        await returned(url);
        await until(async () => (await state()).path === '/desktop/finish', 'the page that finishes it');
        await stillA([]);
    },
    'control: Close and Remove still work': async () => {
        await click('workspace');
        await until(async () => (await state()).front === 'workspace', 'the workspace');
        await act('screen settings');
        await until(async () => (await state()).front === 'panel', 'the panel');
        await click('forget-server');
        await until(async () => (await state()).saved === '', 'no server');
        await until(() => find('own-server'), 'signing in');
        same((await state()).front, 'screens', 'the view');
    },
});

const slot = (tag) => ({ setup: (_, { slots }) => () => h(tag, slots.default?.()) });
const UButton = {
    props: ['loading', 'disabled', 'color', 'variant', 'size', 'icon', 'block', 'square', 'type'],
    setup: (props, { slots }) => () => h('button', { type: props.type ?? 'button', disabled: !!props.disabled }, slots.default?.()),
};
const UInput = {
    props: ['modelValue', 'disabled', 'size'], emits: ['update:modelValue'],
    setup: (props, { emit }) => () => h('input', { value: props.modelValue, disabled: props.disabled, onInput: (event) => emit('update:modelValue', event.target.value) }),
};
addEventListener('load', async () => {
    let result = 'ok';
    try {
        const router = createRouter({ history: createWebHistory('/'), routes: [{ path: '/:any(.*)*', component: DesktopScreen }] });
        const app = createApp({ render: () => h(RouterView) });
        app.component('UButton', UButton).component('UInput', UInput).component('USwitch', slot('i')).component('UIcon', slot('i'));
        app.use(router).mount('#app');
        await until(() => find('switch-server'), 'the settings');
        if (name) await tests[name]();
        else result = JSON.stringify(Object.keys(tests));
    } catch (error) {
        result = String(error.message ?? error);
    }
    await act('done ' + result);
});
