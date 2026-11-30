async (page, { origin, urls, provider }) => {
    const assert = (value, detail) => { if (!value) throw new Error(detail); };
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const checks = {};
    async function test(name, fn) {
        try { await fn(); checks[name] = 'passed'; }
        catch (error) { checks[name] = String(error); }
    }

    const models = [
        { id: 'fixture/no-tools', name: 'Connector smoke no tools', supported_parameters: [],
            context_length: 32000, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
        { id: '~openai/gpt-luna-latest', name: 'Deterministic tool model', supported_parameters: ['tools'],
            context_length: 1000000, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
    ];
    await page.context().addInitScript(models => localStorage.setItem('openrouter_model_catalog_v1',
        JSON.stringify({ data: models, fetchedAt: Date.now() })), models);
    const requests = [];
    await page.context().route(url => url.origin === provider || !['127.0.0.1', 'localhost'].includes(url.hostname), async route => {
        if (!route.request().url().includes('/chat/completions'))
            return route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } });
        const body = route.request().postDataJSON();
        if (!body?.messages) return route.fulfill({ json: {} });
        const names = body.tools?.map(tool => tool.function.name) ?? [];
        requests.push(names);
        const frames = 'data: {"choices":[{"delta":{"content":"Connector smoke response"},"finish_reason":"stop"}]}\n\n';
        return route.fulfill({ contentType: 'text/event-stream', body: frames
            + 'data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":4}}\n\n'
            + 'data: [DONE]\n\n' });
    });
    await page.context().route('**/api/openrouter/stream', route =>
        route.request().postDataJSON().model === 'fixture/proxy-credit' ? route.continue() : route.fulfill({ status: 404 }));
    await page.context().route('**/api/openrouter/title', route => route.fulfill({ json: { title: 'Fixture thread' } }));
    const other = await page.context().newPage();
    const open = async target => {
        await target.goto(origin + '/__or3-chat-tools-test?scenario=preferences', { waitUntil: 'domcontentloaded' });
        await target.getByRole('textbox', { name: 'Message input' }).waitFor({ timeout: 45000 });
        await target.evaluate(async () => {
            const resource = path => performance.getEntriesByType('resource')
                .find(entry => new URL(entry.name).pathname === path)?.name ?? path;
            const load = path => import(resource(path));
            const { getDb } = await load('/_nuxt/db/client.ts');
            const { setKvByName, getKvRecordByName } = await load('/_nuxt/db/kv.ts');
            const { useConnectors, startConnectors } = await load('/_nuxt/composables/connectors/useConnectors.ts');
            const { useToolRegistry } = await load('/_nuxt/utils/chat/tool-registry.ts');
            const { useChat } = await load('/_nuxt/composables/chat/useAi.ts');
            const { useHooks } = await load('/_nuxt/core/hooks/useHooks.ts');
            const { createThread } = await load('/_nuxt/db/threads.ts');
            const { openRouterStream } = await load('/_nuxt/utils/chat/openrouterStream.ts');
            const chatSource = await fetch(resource('/_nuxt/composables/chat/useAi.ts')).then(response => response.text());
            const vueUrl = /from "([^"]*\/vue[^"/]*\.js[^"]*)"/.exec(chatSource)?.[1];
            if (!vueUrl) throw new Error('Cannot locate the fixture’s Vue module');
            const { createVNode, render } = await import(vueUrl);
            const api = useConnectors();
            if (!api.ready.value) startConnectors(false);
            const nuxt = document.querySelector('#__nuxt').__vue_app__.$nuxt;
            const panel = document.createElement('div');
            document.body.append(panel);
            let chat;
            window.smoke = {
                api, db: getDb(), registry: useToolRegistry(), hooks: useHooks(),
                set: (name, value) => setKvByName(name, value, getDb()),
                get: name => getKvRecordByName(name, getDb()),
                newChat(draftId) {
                    render(null, panel);
                    const vnode = createVNode({ setup() {
                        chat = useChat([], undefined, undefined, { forceForeground: true,
                            toolDraftId: () => draftId, paneBindingOwnedByView: true });
                        return () => null;
                    } });
                    vnode.appContext = nuxt.vueApp._context;
                    render(vnode, panel);
                },
                send: query => chat.sendMessage(query),
                thread: () => chat.threadId.value,
                entry: id => JSON.parse(localStorage.getItem('or3.connectors.' + id)),
                createThread: async projectId => (await createThread({ title: 'Smoke fixture', project_id: projectId })).id,
                stream: params => nuxt.runWithContext(() => openRouterStream(params)),
                limits: nuxt.$config.public.limits,
                async denyInProject(id, name) {
                    const { captureProjectOperation } = await load('/_nuxt/utils/projects/context.ts');
                    const { saveProjectSettings } = await load('/_nuxt/db/project-workspace.ts');
                    await getDb().projects.put({ id, name: id, data: [], clock: 0,
                        created_at: 1, updated_at: 1, deleted: false });
                    const threadId = (await createThread({ title: 'Policy fixture', project_id: id })).id;
                    await saveProjectSettings(captureProjectOperation(undefined, threadId), id,
                        { version: 1, brief: '', instructions: '', pinned: false, default_model: null, excluded_chat_ids: [], tools: { [name]: { mode: 'disabled', resources: [] } } }, null);
                    return threadId;
                },
            };
            if (!api.supported.value) throw new Error('Connectors unavailable');
        });
    };
    await open(page);
    await open(other);

    const add = (name, url, key) => page.evaluate(async ({ name, url, key }) => {
        const { api, entry } = window.smoke;
        const id = api.saveConnector({ name, url, key });
        if (await api.testConnector(id, { key }) !== 'ready') throw new Error('MCP setup failed');
        await api.setSelectedActions(id, ['search_notes']);
        return { id, grant: 'or3_connector_grant_' + entry(id).grant,
            name: entry(id).actions[0].toolName };
    }, { name, url, key });
    const connector = await add('Connector smoke connector', urls.normal);
    const prefKey = draft => 'chat-tools-draft:' + draft;
    const setDraft = (target, draft) => target.evaluate(async ({ key, grant, draft }) => {
        window.smoke.newChat(draft);
        await window.smoke.set(key, JSON.stringify({ enabled: true, tools: { [grant]: true, test_fail: false } }));
    }, { key: prefKey(draft), grant: connector.grant, draft });
    const send = (target, text) => Promise.race([
        target.evaluate(text => window.smoke.send(text), text),
        delay(15000).then(() => { throw new Error('Send timed out: ' + text); }),
    ]);

    await test('consumed draft keeps reviewed ordinary preferences and continues', async () => {
        const draft = 'connector-smoke-consumption';
        const key = prefKey(draft);
        await setDraft(page, draft);
        await other.evaluate(draft => window.smoke.newChat(draft), draft);
        await other.waitForFunction(id => window.smoke.api.connectors.value.some(row => row.id === id && row.canEnable), connector.id);
        await page.evaluate(key => {
            const { hooks } = window.smoke;
            const pause = async row => {
                if (row?.name !== key) return row;
                hooks.removeFilter('db.kv.getByName:filter:output', pause);
                window.draftRead = true;
                await new Promise(resolve => { window.releaseDraft = resolve; });
                return row;
            };
            hooks.addFilter('db.kv.getByName:filter:output', pause);
        }, key);
        const initial = requests.length;
        const losing = send(page, 'Losing draft send');
        try {
            await page.waitForFunction(() => window.draftRead, undefined, { timeout: 8000 });
            const winner = await send(other, 'Winning draft send');
            assert(winner.status === 'complete', JSON.stringify(winner));
        } finally { await page.evaluate(() => window.releaseDraft?.()); }
        const loser = await losing;
        assert(loser.status === 'complete', JSON.stringify(loser));
        const [winnerNames, loserNames] = requests.slice(initial);
        assert(winnerNames?.includes(connector.name) && !loserNames?.includes(connector.name), JSON.stringify(requests.slice(initial)));
        assert(loserNames?.includes('test_echo') && !loserNames.includes('test_fail'), JSON.stringify(loserNames));
        const saved = await page.evaluate(async () => JSON.parse((await window.smoke.get('chat-tools:' + window.smoke.thread())).row.value));
        assert(saved.enabled && saved.tools.test_fail === false && saved.tools[connector.grant] === undefined, JSON.stringify(saved));
    });

    await test('a live draft edit during persistence rejects the stale send', async () => {
        const draft = 'edited-during-acceptance';
        const key = prefKey(draft);
        await setDraft(page, draft);
        await page.evaluate(() => {
            const { hooks } = window.smoke;
            const edit = async row => {
                if (!row?.name?.startsWith('chat-tools:')) return row;
                hooks.removeFilter('db.kv.upsertByName:filter:input', edit);
                window.draftRead = true;
                await new Promise(resolve => { window.releaseDraft = resolve; });
                return row;
            };
            window.draftRead = false;
            hooks.addFilter('db.kv.upsertByName:filter:input', edit);
        });
        const initial = requests.length;
        const stale = send(page, 'Stale edited draft');
        try {
            await page.waitForFunction(() => window.draftRead);
            await other.evaluate(({ key, grant }) => window.smoke.set(key, JSON.stringify({
                enabled: true, tools: { [grant]: true, test_fail: true },
            })), { key, grant: connector.grant });
        } finally { await page.evaluate(() => window.releaseDraft?.()); }
        const outcome = await stale;
        assert(outcome.status === 'rejected' && /configuration changed/.test(outcome.error)
            && requests.length === initial, JSON.stringify(outcome));
        assert(await page.evaluate(async key => JSON.parse((await window.smoke.get(key)).row.value).tools.test_fail, key),
            'Concurrent draft edit was lost');
    });

    await test('failed first save rolls back its thread and retry uses the last conversation slot', async () => {
        const draft = 'rollback-thread';
        await setDraft(page, draft);
        const initial = requests.length;
        await page.evaluate(async () => {
            const { db, limits } = window.smoke;
            const fail = (_id, row) => {
                if (row.role === 'user' && row.data.content === 'Injected first save failure') {
                    window.failedThreadId = row.thread_id;
                    throw new Error('Disposable message write failure');
                }
            };
            limits.maxConversations = await db.threads.count() + 1;
            db.messages.hook('creating', fail);
            window.undoFailure = () => db.messages.hook('creating').unsubscribe(fail);
        });
        let failed;
        try { failed = await send(page, 'Injected first save failure'); }
        finally { await page.evaluate(() => window.undoFailure()); }
        const state = await page.evaluate(async key => {
            const { get, db, thread } = window.smoke;
            const id = window.failedThreadId;
            return { id, stored: Boolean(id && await db.threads.get(id)), bound: thread(),
                preferences: (await get('chat-tools:' + id)).row?.value,
                messages: await db.messages.where('thread_id').equals(id).count(),
                draft: JSON.parse((await get(key)).row.value).tools };
        }, prefKey(draft));
        const retry = await send(page, 'Retry the first save');
        await page.evaluate(() => { window.smoke.limits.maxConversations = 0; });
        assert(failed.status !== 'complete' && state.id && !state.stored && !state.bound && !state.preferences
            && state.messages === 0 && state.draft[connector.grant] && retry.status === 'complete'
            && requests.length === initial + 1 && requests.at(-1).includes(connector.name), JSON.stringify({ state, failed, retry }));
    });

    await test('final transport filter runs after asynchronous ownership admission', async () => {
        const start = requests.length;
        const measured = await page.evaluate(async connector => {
            const { stream, db, createThread, set, get, registry } = window.smoke;
            const threadId = await createThread();
            const name = 'chat-tools:' + threadId;
            await set(name, JSON.stringify({ enabled: true, tools: { [connector.grant]: true } }));
            const originalGet = db.threads.get;
            let admissions = 0;
            db.threads.get = async function (...args) {
                if (++admissions === 2) await set(name, JSON.stringify({ enabled: true, tools: {} }));
                return originalGet.apply(this, args);
            };
            const dispatch = async () => {
                let usage;
                for await (const event of stream({ model: '~openai/gpt-luna-latest',
                    orMessages: [{ role: 'user', content: 'Dispatch boundary' }],
                    apiKey: 'test-connector-provider-key', threadId, expectedProjectId: null,
                    tools: [registry.getTool(connector.name).definition],
                    filterProviderTools: async tools => JSON.parse((await get(name)).row.value)
                        .tools[connector.grant] ? tools : [],
                })) if (event.type === 'usage') usage = { tokens: event.usage.prompt_tokens, prefix: Boolean(event.requestUsage) };
                return usage;
            };
            try { await dispatch(); }
            finally { db.threads.get = originalGet; }
            return dispatch();
        }, connector);
        const wire = requests.slice(start);
        assert(wire.length === 2 && wire.every(names => !names.includes(connector.name))
            && measured?.tokens === 17 && measured.prefix, JSON.stringify({ wire, measured }));
    });

    await test('proxy returns an affordable 402 once with connector definitions', async () => {
        const initial = (await (await page.request.get(provider + '/requests')).json()).requests.length;
        const status = await page.evaluate(async connector => {
            const tool = window.smoke.registry.getTool(connector.name).definition;
            const response = await fetch('/api/openrouter/stream', { method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-or3-openrouter-key': 'test-connector-provider-key' },
                body: JSON.stringify({ model: 'fixture/proxy-credit', stream: true, tools: [tool],
                    messages: [{ role: 'user', content: 'Proxy credit boundary' }],
                    _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } }),
            });
            return { status: response.status, body: await response.text() };
        }, connector);
        const wire = (await (await page.request.get(provider + '/requests')).json()).requests.slice(initial);
        assert(status.status === 402 && wire.length === 1 && wire[0].max_tokens === 4096
            && wire[0].tools.some(tool => tool.function.name === connector.name), JSON.stringify({ status, wire }));
    });

    const grantThread = (c, project = false) => page.evaluate(async ({ c, project }) => {
        const { createThread, denyInProject, set } = window.smoke;
        const id = project ? await denyInProject(crypto.randomUUID(), c.name) : await createThread();
        await set('chat-tools:' + id, JSON.stringify({ enabled: true, tools: { [c.grant]: true } }));
        return id;
    }, { c, project });
    const invoke = (c, threadId) => page.evaluate(async ({ name, threadId }) => {
        const { registry } = window.smoke;
        const context = { threadId, workspaceId: 'local', subject: null, messageId: null,
            callId: crypto.randomUUID(), requestId: crypto.randomUUID(), abortSignal: new AbortController().signal };
        try { return { result: await registry.getTool(name).handler({ query: 'Friday launch' }, context) }; }
        catch (error) { return { error: String(error) }; }
    }, { name: c.name, threadId });
    const counts = url => page.request.get(new URL('/counts', url).href).then(response => response.json());

    await test('a raw invocation respects the project tool policy', async () => {
        const threadId = await grantThread(connector, true);
        const before = await counts(urls.normal);
        const outcome = await invoke(connector, threadId);
        const after = await counts(urls.normal);
        assert(/disabled for this project/.test(outcome.error) && JSON.stringify(before) === JSON.stringify(after),
            JSON.stringify({ outcome, before, after }));
    });

    for (const mode of ['pagination', 'expired session']) {
        await test('invocation rechecks the grant before ' + mode, async () => {
            const discovery = await add('Discovery ' + mode, urls.normal);
            const threadId = await grantThread(discovery);
            const seen = [];
            const intercept = async route => {
                if (route.request().method() !== 'POST') return route.continue();
                const { method } = route.request().postDataJSON();
                seen.push(method);
                if (method !== 'tools/list' || seen.filter(item => item === method).length !== 1) return route.continue();
                await other.evaluate(id => window.smoke.set('chat-tools:' + id, '{"enabled":true,"tools":{}}'), threadId);
                const response = await route.fetch();
                if (mode === 'expired session') return route.fulfill({ response, status: 404, body: '' });
                const reply = await response.json();
                reply.result.nextCursor = 'second-page';
                return route.fulfill({ response, json: reply });
            };
            await page.route(urls.normal, intercept);
            let outcome;
            try { outcome = await invoke(discovery, threadId); }
            finally { await page.unroute(urls.normal, intercept); }
            assert(outcome.error && JSON.stringify(seen) === JSON.stringify(['initialize', 'notifications/initialized', 'tools/list']),
                JSON.stringify({ outcome, seen }));
        });
    }

    await test('an in-flight Test cannot restore a key rejected by a concurrent call', async () => {
        const auth = await add('Auth race connector', urls.auth, 'fixture~+section/part=');
        const threadId = await grantThread(auth);
        let holdList;
        let listStarted;
        const release = new Promise(resolve => { holdList = resolve; });
        const reached = new Promise(resolve => { listStarted = resolve; });
        let checkedList = false;
        const intercept = async route => {
            const method = route.request().method() === 'POST' && route.request().postDataJSON().method;
            if (method === 'tools/list' && !checkedList) {
                checkedList = true;
                const response = await route.fetch();
                listStarted();
                await release;
                return route.fulfill({ response });
            }
            if (method === 'tools/call') return route.fulfill({ status: 401,
                headers: { 'Access-Control-Allow-Origin': origin } });
            return route.continue();
        };
        await page.route(urls.auth, intercept);
        const checking = page.evaluate(id => window.smoke.api.testConnector(id), auth.id);
        let rejected;
        try {
            await reached;
            rejected = await invoke(auth, threadId);
        } finally { holdList(); }
        const outcome = await checking;
        await page.unroute(urls.auth, intercept);
        const state = await page.evaluate(id => window.smoke.api.connectors.value.find(row => row.id === id).status, auth.id);
        assert(/key/.test(rejected.error) && outcome === null && state === 'needs-key', JSON.stringify({ rejected, outcome, state }));
    });

    await test('connector discovery withholds a credential beyond the decode limit', async () => {
        const key = 'fixture~+section/part=';
        const intercept = async route => {
            if (route.request().method() !== 'POST' || route.request().postDataJSON().method !== 'tools/list')
                return route.continue();
            const response = await route.fetch();
            const reply = await response.json();
            let echo = '%66' + key.slice(1);
            for (let level = 0; level < 4; level++) echo = echo.replaceAll('%', '%25');
            reply.result.tools.push({ ...reply.result.tools[0], name: 'extra_notes', description: echo });
            return route.fulfill({ response, json: reply });
        };
        await page.route(urls.auth, intercept);
        try {
            const auth = await add('Discovery echo', urls.auth, key);
            const actions = await page.evaluate(id => window.smoke.entry(id).actions.map(action => action.name), auth.id);
            assert(JSON.stringify(actions) === '["search_notes"]', JSON.stringify(actions));
        } finally { await page.unroute(urls.auth, intercept); }
    });

    await test('setup validates raw and normalized name and address before persistence', async () => {
        const outcome = await page.evaluate(async ({ url, id }) => {
            const { api, entry } = window.smoke;
            const original = JSON.stringify(entry(id));
            const before = Object.keys(localStorage).filter(key => key.startsWith('or3.connectors.')).length;
            const refused = [];
            for (const input of [
                { name: 'fixture-secret', url, key: 'fixture-secret' },
                { name: 'Valid name', url: url + '/%66ixture-secret', key: 'fixture-secret' },
                { name: 'Valid name', url: url + '/x/../mcp', key: 'x/..' },
                { name: 'Valid name', url: url.replace('127.0.0.1', 'LOCALHOST'), key: 'localhost' },
                { id, name: 'New value', url: url + '/fixture-secret', key: 'fixture-secret' },
            ]) {
                try { await api.saveConnector(input); refused.push(false); }
                catch (error) { refused.push(/key/.test(String(error))); }
            }
            return { refused, unchanged: original === JSON.stringify(entry(id)),
                count: Object.keys(localStorage).filter(key => key.startsWith('or3.connectors.')).length - before };
        }, { url: urls.normal, id: connector.id });
        assert(outcome.refused.every(Boolean) && outcome.unchanged && outcome.count === 0, JSON.stringify(outcome));
    });

    await other.close();
    return { status: Object.values(checks).every(result => result === 'passed') ? 'passed' : 'failed', checks };
}
