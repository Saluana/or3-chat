// Fixed actions for the two-browser check. Only the fixture binding and journal checks use the API.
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
    const chat = visible('.chat-container-root:has(.agent-name)');
    switch (step) {
        case 'site':
            if (visible('.desktop-screen [data-chats]')) return (await bridge.settings()).siteOrigin;
            break;
        case 'practice': {
            const state = await api('GET', '/api/state');
            if (!state.host.userEnabled) return;
            if (!state.bindings.length) await api('POST', '/api/bindings', { agentKey: 'simulated' });
            return 'ok';
        }
        case 'link':
            if (visible('[data-link-device]:enabled')) return 'ok';
            break;
        case 'offer':
            return click(visible('[data-link-device]'));
        case 'code':
            return visible('.devices__code')?.innerText.replace(/\D/g, '');
        case 'linked':
            if (visible('[data-remove]')) return 'ok';
            break;
        case 'chats':
            return click(visible('[data-chats]'));
        case 'agents':
            visible('[aria-label="Dismiss welcome"]')?.click();
            return click([...document.querySelectorAll('button')].find((el) =>
                el.getClientRects().length && (el.innerText.trim() === 'Agents' || el.ariaLabel === 'Agents')));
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
            if (visible('.devices')?.innerText.includes('was removed') && !visible('[data-remove]')) return 'ok';
            break;
        default:
            return 'failed';
    }
};
