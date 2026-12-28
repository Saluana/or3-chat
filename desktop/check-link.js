// Fixed actions for the two-browser check. Only the fixture binding and journal checks use the API.
// The checked window is never on screen, where WebKit draws no frames. Closing cards would stay in the pictures.
window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 16);
window.cancelAnimationFrame = clearTimeout;
window.checkMac = async (step) => {
    const bridge = window.__OR3_DESKTOP__;
    const visible = (selector) => [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length);
    const click = (el) => {
        if (!el || el.disabled) return;
        el.click();
        return 'ok';
    };
    async function api(method, path, body) {
        const result = await bridge.request({ method, path, body });
        if (result.status !== 200) throw Error('Request failed');
        return result.body;
    }
    const chat = visible('[data-or3-agent-thread]');
    switch (step) {
        case 'site':
            // Nobody signs in here.
            click(visible('[data-without-account]'));
            // The login page may take a moment to appear, so being elsewhere isn't enough.
            if (location.pathname !== '/agents/this-mac' && localStorage.getItem('or3:desktop:signed-in-or-without')) return (await bridge.settings()).siteOrigin;
            break;
        case 'practice': {
            const state = await api('GET', '/api/state');
            // A person's own agents are connected on their page. This one is only for tests.
            if (!state.host.userEnabled) await api('PATCH', '/api/host/toggles', { instanceEnabled: true, userEnabled: true });
            if (!state.bindings.length) await api('POST', '/api/bindings', { agentKey: 'simulated' });
            return 'ok';
        }
        case 'thread': {
            // The practice agent isn't listed for people, so its chat is made here.
            const { bindings, threads } = await api('GET', '/api/state');
            return (threads[0] ?? (await api('POST', '/api/threads', { bindingId: bindings[0].id })).thread).id;
        }
        case 'waiting':
            if (visible('[data-cancel-link]')) return 'ok';
            break;
        case 'devices':
            if (visible('.desktop-agents-page__devices')) return 'ok';
            if (!visible('.desktop-agents')) location.hash = 'or3-mac=agents';
            break;
        case 'code':
            return visible('.devices__code')?.innerText.replace(/\D/g, '');
        case 'linked':
            if (visible('[data-remove]')) return 'ok';
            // What can be changed waits behind the device's row.
            click(visible('[data-access]'));
            break;
        case 'settings':
            if (!location.search.includes('core:mac-app')) location.hash = 'or3-mac=settings';
            if (visible('[data-setting]')) return 'ok';
            break;
        case 'chats':
            click(visible('[aria-label="Close dashboard"]'));
            if (!visible('[aria-label="Close dashboard"]')) return 'ok';
            break;
        case 'agents':
            visible('[aria-label="Dismiss welcome"]')?.click();
            return click([...document.querySelectorAll('button')].find((el) =>
                el.getClientRects().length && (el.innerText.trim() === 'Agents' || el.ariaLabel === 'Agents')));
        case 'manage':
            // The settings icon beside "+ Agent" opens the dashboard's Agents page.
            if (visible('.desktop-agents')) return 'ok';
            click(visible('[data-manage-agents]'));
            break;
        case 'open':
            return click(visible('.agent-open'));
        case 'received':
            if (chat?.innerText.includes('Hello from the browser') && chat.innerText.includes('watch it arrive'))
                return 'ok';
            break;
        case 'type': {
            const editor = chat?.querySelector('.agent-composer .tiptap.ProseMirror[contenteditable=true]');
            if (!editor) return;
            editor.focus();
            return document.execCommand('insertText', false, 'Hello from the Mac') ? 'ok' : 'failed';
        }
        case 'send':
            return click(chat?.querySelector('[aria-label="Send message"]'));
        case 'sent':
            if (chat?.innerText.includes('Hello from the Mac') && chat.innerText.split('watch it arrive').length === 3)
                return 'ok';
            break;
        case 'delivered': {
            if (!chat?.innerText.includes('One waiting message') || !chat.innerText.includes('watch it arrive')) return;
            const { threads } = await api('GET', '/api/state');
            if (threads.length !== 2) return 'failed';
            for (const { id } of threads) {
                const { turns, messages } = await api('GET', '/api/threads/' + id + '/messages');
                const expected = messages.some((m) => m.content === 'One waiting message')
                    ? ['One waiting message'] : ['Hello from the browser', 'Hello from the Mac'];
                if (turns.length !== expected.length || messages.length !== 2 * expected.length ||
                    turns.some((t) => t.state !== 'completed') ||
                    expected.some((text) => messages.filter((m) => m.content === text).length !== 1)) return 'failed';
            }
            return 'ok';
        }
        case 'remove':
            return click(visible('[data-remove]'));
        case 'confirm':
            return click(visible('[data-confirm-remove]'));
        case 'removed':
            if (visible('.devices')?.innerText.includes('was removed') && !visible('[data-access]')) return 'ok';
            break;
        case 'screen':
            return document.querySelector('.desktop-screen__title')?.innerText ??
                (visible('[data-without-account]') ? 'Sign in' : visible('[data-continue]') ? 'Use your own server' : undefined);
        case 'signed-in':
            return window.checkSignIn;
        case 'look': {
            const root = document.documentElement;
            const mode = [...root.classList].find((name) => /^(light|dark)(-(medium|high)-contrast)?$/.test(name));
            return [mode, root.dataset.theme, localStorage.getItem('theme')].join('|');
        }
        default: {
            // The server screens' own command, with what a person would have typed.
            if (step.startsWith('server ')) return JSON.stringify(await bridge.server(JSON.parse(step.slice(7))));
            if (step.startsWith('sign-in ')) {
                window.checkSignIn = undefined;
                void bridge.server({ action: 'signIn', address: step.slice(8) || undefined })
                    .then((status) => (window.checkSignIn = JSON.stringify(status)));
                return 'ok';
            }
            if (step.startsWith('connect ')) {
                window.checkSignIn = undefined;
                const [challenge, state] = step.slice(8).split(' ');
                void bridge.openRouter({ challenge, state }).then((code) => (window.checkSignIn = 'code ' + code), () => (window.checkSignIn = 'refused'));
                return 'ok';
            }
            if (step.startsWith('open-offer ')) {
                const { origin, offer } = JSON.parse(step.slice(11));
                return await bridge.openLink(origin + '/agents/link#offer=' + btoa(JSON.stringify(offer)));
            }
            if (step.startsWith('get ')) return JSON.stringify(await api('GET', step.slice(4)));
            if (step.startsWith('press ')) return click(visible(step.slice(6)));
            return 'failed';
        }
    }
};
