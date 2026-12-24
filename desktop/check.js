(async () => {
    const bridge = window.__OR3_DESKTOP__;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let step = 'bridge';
    window.checkResult = step;
    const assert = (ok, msg) => {
        if (!ok) throw Error(msg);
    };
    async function api(method, path, body) {
        step = method + ' ' + path.split('/').slice(0, 3).join('/');
        const { status, body: result } = await bridge.request({ method, path, body });
        assert(status === 200, status + ' ' + result?.code);
        return result;
    }
    let eventCount = 0,
        ended = 0;
    function subscribe() {
        bridge.events(
            undefined,
            (item) => {
                if (item.type === 'event') eventCount++;
            },
            () => {
                ended++;
                setTimeout(subscribe, 1000);
            },
        );
    }
    try {
        assert(!window.__TAURI_INTERNALS__ && !window.ipc, 'internals');
        assert(bridge.version === 1, 'version');
        assert((await bridge.settings()).provider === 'iroh', 'settings');
        const probe = await bridge.request({ method: 'GET', path: '/api/prompts', from: 'shell' });
        if (probe.status === 409 && probe.body.code === 'terminal_running') {
            const answer = await bridge.request({ method: 'POST', path: '/api/desktop/take-over', body: {} });
            if (answer.status === 409) {
                window.checkResult = 'takeover declined';
                return;
            }
            assert(answer.status === 200, 'takeover');
        } else assert(probe.status === 403, 'prompts');
        const rejected = await window.webkit.messageHandlers.or3.postMessage({ cmd: 'execute' }).then(
            () => false,
            () => true,
        );
        assert(rejected, 'extra command');
        assert(
            (await bridge.request({ method: 'PATCH', path: '/api/desktop/status', body: { paused: true } }))
                .status === 404,
            'control',
        );
        await bridge.settings({ siteOrigin: 'http://example.org' }).then(
            () => {
                throw Error('insecure');
            },
            () => {},
        );
        const controller = new AbortController();
        controller.abort();
        await bridge.request({ method: 'GET', path: '/api/state' }, controller.signal).then(
            () => {
                throw Error('abort');
            },
            () => {},
        );
        await bridge.openLink('https://example.org');
        await bridge.openLink('file:///').then(
            () => {
                throw Error('file');
            },
            () => {},
        );
        subscribe();
        await api('PATCH', '/api/host/toggles', { instanceEnabled: true, userEnabled: true });
        // The check build refuses this native prompt before any install work.
        await api('POST', '/api/installs', { agentKey: 'codex' });
        let state = await api('GET', '/api/state');
        let binding = state.bindings.find((b) => b.agentKey === 'simulated');
        if (!binding) binding = (await api('POST', '/api/bindings', { agentKey: 'simulated' })).binding;
        if (binding.status !== 'connected') {
            await api('POST', '/api/bindings/' + binding.id + '/reconnect', {});
            binding = (await api('GET', '/api/state')).bindings.find((b) => b.agentKey === 'simulated');
        }
        let path,
            lastStream,
            sent = 0;
        const receipts = [];
        for (const thread of state.threads.filter((t) => t.bindingId === binding.id)) {
            const result = await api('GET', '/api/threads/' + thread.id + '/messages');
            assert(
                result.turns.every((t) => t.state === 'completed'),
                'saved history',
            );
            sent += result.turns.length;
        }
        const start = sent;
        for (let i = 0; ; i++) {
            try {
                if (i % 6 === 0) {
                    binding = (await api('GET', '/api/state')).bindings.find(
                        (b) => b.agentKey === 'simulated',
                    );
                    // Practice sessions exist only in memory. Check the old history after
                    // a helper restart, then start a new chat without resending anything.
                    if (lastStream !== ended) {
                        for (const old of receipts) {
                            const history = await api('GET', old.path);
                            assert(
                                history.turns.length === old.count &&
                                    history.messages.length === old.count * 2,
                                'history changed',
                            );
                        }
                        const { thread } = await api('POST', '/api/threads', { bindingId: binding.id });
                        path = '/api/threads/' + thread.id + '/messages';
                        lastStream = ended;
                        receipts.push({ path, count: 0 });
                    }
                    await api('POST', path, {
                        text: 'Practice ' + crypto.randomUUID(),
                        idempotencyKey: crypto.randomUUID(),
                        hostGeneration: binding.hostGeneration,
                        bindingGeneration: binding.bindingGeneration,
                    });
                    sent++;
                    receipts.at(-1).count++;
                    await wait(2000);
                }
                const { turns, messages } = await api('GET', path);
                const complete = turns.filter((t) => t.state === 'completed').length;
                window.checkResult = [
                    complete === receipts.at(-1).count && messages.length === complete * 2
                        ? 'ok'
                        : 'incomplete',
                    start,
                    sent,
                    turns.length,
                    complete,
                    messages.length,
                    eventCount,
                    ended,
                    !!navigator.mediaDevices?.getUserMedia,
                    !!document.querySelector('[contenteditable=true]'),
                    document.body.innerText.length,
                ].join(' ');
            } catch (e) {
                window.checkResult = 'poll ' + step + ' ' + e.message;
            }
            await wait(5000);
        }
    } catch (e) {
        window.checkResult = 'failed ' + step + ' ' + e.message;
    }
})();
