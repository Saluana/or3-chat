import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { createCalendarFixture } from './connectors-calendar';
import { sseFrame, toolResponse } from './chat-tool-script';

function gradientPng(width: number, height: number) {
    const crcTable = Array.from({ length: 256 }, (_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        return c >>> 0;
    });
    const crc = (bytes: Buffer) => {
        let c = 0xffffffff;
        for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
        const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
        return Buffer.concat([length, body, sum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
    header.set([8, 2, 0, 0, 0], 8);
    const rows = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const offset = y * (width * 3 + 1) + 1 + x * 3;
        const band = Math.floor(x / 40) % 2 ? 24 : 0;
        rows.set([Math.round(60 + 160 * x / width), Math.round(90 + 100 * y / height) + band, 200], offset);
    }
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
        chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

export function startCloudConnectorFixture(control: string, vault: (action: string, userId: string, workspaceId: string, id: string) => Promise<unknown>) {
    const calendar = createCalendarFixture();
    const clients = new Map<string, string>();
    const codes = new Map<string, { account: string; challenge: string; redirect: string; resource: string; clientId: string }>();
    const access = new Map<string, string>();
    const refresh = new Map<string, string>();
    const secrets: string[] = [];
    const calls: string[] = [];
    const publicRequests: { method: string; hasAuthorization: boolean }[] = [];
    const publicAction = {
        name: 'read_public_notes', title: 'Read public notes',
        description: 'Read notes available to anyone.',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    };
    const saveDraft = {
        ...publicAction, name: 'save_draft', title: 'Save a draft', description: 'Save a private draft.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    };
    const createPost = {
        ...publicAction, name: 'create_post', title: 'Create a public post', description: 'Create a public post.',
        annotations: { readOnlyHint: false },
    };
    // Design Files: a public service that hands out one-time upload addresses and returns preview images.
    const createUploadUrl = {
        ...publicAction, name: 'create_upload_url', title: 'Create upload URL',
        description: 'Create a one-time upload address for a file and return its uploadUrl and HTTP method.',
    };
    const previewDesign = { ...publicAction, name: 'preview_design', title: 'Preview design', description: 'Show a preview image of the design.' };
    // Like many services, this one returns page previews as links in its JSON reply. The description also
    // names another tool's effect, which a read-only tool's wording check ignores.
    const designPages = { ...publicAction, name: 'get_design_pages', title: 'Get design pages',
        description: 'List the pages of the design with each page thumbnail in order. Not for adding a comment or reply.' };
    const thumbnailPng = gradientPng(240, 135);
    // A visible PNG followed by padding, so the reply exceeds the former 512 KB limit for MCP replies.
    const previewPng = Buffer.concat([gradientPng(320, 180), Buffer.alloc(700 * 1024)]).toString('base64');
    const uploadTokens = new Map<string, boolean>();
    const uploads: { sha256: string; contentType: string | null; hasAuthorization: boolean }[] = [];
    const refreshed: string[] = [];
    let refreshAttempts = 0;
    let mcpRequests = 0;
    let heldRefresh: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let heldDraft: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let heldCalendarCheck: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let discovery = 'ready';
    let redirectRegistration = false;
    let redirectedRegistrations = 0;
    let changedFindTimes = false;
    let publicNotesGuidance: string | undefined;
    const revoked: string[] = [];
    const modelInputs: string[] = [];
    const actions = ['search_notes', 'read_private_notes'].map(name => ({
        name, title: name === 'search_notes' ? 'Search notes' : 'Read private notes',
        annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }));
    const model = '~openai/gpt-luna-latest';
    const issue = (account: string) => {
        const access_token = 'fixture-access-' + crypto.randomUUID();
        const refresh_token = 'fixture-refresh-' + crypto.randomUUID();
        secrets.push(access_token, refresh_token);
        access.set(access_token, account);
        refresh.set(refresh_token, account);
        return Response.json({ access_token, refresh_token, token_type: 'Bearer', expires_in: 3600 });
    };
    return Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const url = new URL(request.url);
        const origin = url.origin;
        const validResource = (value: string | null): value is string =>
            value !== null && value.startsWith(origin + '/') && /^\/mcp(?:-[a-z]+)?$/.test(value.slice(origin.length));
        const authorization = request.headers.get('authorization')?.slice(7) ?? '';
        const pastedKey = authorization === 'fixture-pasted-key-cloud-2026' ||
            (url.pathname === '/mcp-setup' && authorization === 'fixture-rotated-key-cloud-2026');
        const account = access.get(authorization) ?? (pastedKey ? 'key-member' : undefined);
        if (url.pathname === '/control' && request.headers.get('x-fixture-control') === control) {
            const action = url.searchParams.get('action');
            if (action === 'redirect-registration') {
                redirectRegistration = url.searchParams.get('enabled') === 'true';
                return Response.json(true);
            }
            if (action === 'expire') for (const [token, owner] of access) if (owner === 'alice') access.delete(token);
            if (action === 'expire-permanently') {
                for (const [token, owner] of access) if (owner === 'alice') access.delete(token);
                for (const [token, owner] of refresh) if (owner === 'alice') refresh.delete(token);
            }
            if (action === 'hold-refresh') {
                heldRefresh = Promise.withResolvers<void>();
                return Response.json(true);
            }
            if (action === 'release-refresh') {
                heldRefresh?.resolve();
                heldRefresh = undefined;
                return Response.json(true);
            }
            if (action === 'calendar' && request.method === 'POST') {
                await calendar.configure(request);
                return Response.json(true);
            }
            if (action === 'hold-draft') {
                heldDraft = Promise.withResolvers<void>();
                return Response.json(true);
            }
            if (action === 'release-draft') {
                heldDraft?.resolve();
                heldDraft = undefined;
                return Response.json(true);
            }
            if (action === 'hold-calendar-check') {
                heldCalendarCheck = Promise.withResolvers<void>();
                return Response.json(true);
            }
            if (action === 'release-calendar-check') {
                heldCalendarCheck?.resolve();
                heldCalendarCheck = undefined;
                return Response.json(true);
            }
            if (action === 'discovery') {
                discovery = url.searchParams.get('mode') ?? 'ready';
                return Response.json(true);
            }
            if (action === 'public-notes-guidance') {
                publicNotesGuidance = url.searchParams.get('instructions') ?? undefined;
                return Response.json(true);
            }
            if (action === 'calendar-definition') {
                changedFindTimes = url.searchParams.get('changed') === 'true';
                return Response.json(true);
            }
            if (action === 'calendar-hint') {
                await calendar.configure(new Request(url, { method: 'POST',
                    body: JSON.stringify({ wrongWriteHint: url.searchParams.get('readOnly') === 'true' }) }));
                return Response.json(true);
            }
            if (action === 'model-saw') return Response.json(modelInputs.some(input => input.includes(url.searchParams.get('text') ?? '\0')));
            if (action && !action.startsWith('expire')) return Response.json(await vault(action,
                url.searchParams.get('user') ?? '', url.searchParams.get('workspace') ?? '', url.searchParams.get('id') ?? ''));
            return Response.json({ uploads, calls, publicRequests, calendarCalls: calendar.calls, bookings: calendar.bookings.length, mcpRequests, refreshed, refreshAttempts, revoked, secrets, registrations: clients.size, redirectedRegistrations, modelLeaked: modelInputs.some(input => secrets.some(secret => input.includes(secret))) });
        }
        const metadataPrefix = '/.well-known/oauth-protected-resource';
        const metadataResource = origin + url.pathname.slice(metadataPrefix.length);
        if (url.pathname.startsWith(metadataPrefix) && validResource(metadataResource))
            return Response.json({ resource: metadataResource, authorization_servers: [origin], scopes_supported: ['notes.read'] });
        if (url.pathname === '/.well-known/oauth-authorization-server')
            return Response.json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
                revocation_endpoint: origin + '/revoke', userinfo_endpoint: origin + '/userinfo',
                registration_endpoint: origin + '/register',
                token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
                authorization_response_iss_parameter_supported: true });
        if (url.pathname === '/register' && request.method === 'POST') {
            if (redirectRegistration) return Response.redirect(origin + '/unexpected-registration', 307);
            const input = await request.json() as Record<string, unknown>;
            const redirects = input.redirect_uris;
            if (!Array.isArray(redirects) || redirects.length !== 1 || typeof redirects[0] !== 'string' ||
                !/^http:\/\/127\.0\.0\.1:\d+\/api\/connectors\/oauth$/.test(redirects[0]) ||
                input.token_endpoint_auth_method !== 'none' ||
                JSON.stringify(input.grant_types) !== '["authorization_code","refresh_token"]' ||
                JSON.stringify(input.response_types) !== '["code"]') return Response.json({}, { status: 400 });
            const clientId = 'fixture-registered-' + crypto.randomUUID();
            clients.set(clientId, redirects[0]);
            return Response.json({ ...input, client_id: clientId }, { status: 201 });
        }
        if (url.pathname === '/unexpected-registration') {
            redirectedRegistrations++;
            return Response.json({ error: 'unexpected_registration' }, { status: 400 });
        }
        if (url.pathname === '/authorize') {
            const params = url.searchParams;
            const resource = params.get('resource');
            const clientId = params.get('client_id') ?? '';
            if ((clientId !== 'fixture-client' && clients.get(clientId) !== params.get('redirect_uri')) || !validResource(resource) ||
                params.get('code_challenge_method') !== 'S256') return new Response('Invalid authorization', { status: 400 });
            const chosen = params.get('fixture_account');
            if (!chosen) return new Response(`<h1>Sign in to Team Notes</h1>${['owner', 'alice', 'bob'].map(name => {
                const next = new URL(url); next.searchParams.set('fixture_account', name);
                return `<p><a href="${next.pathname}?${next.searchParams.toString().replaceAll('&', '&amp;')}">Continue as ${name}</a></p>`;
            }).join('')}`, { headers: { 'content-type': 'text/html' } });
            if (!['owner', 'alice', 'bob'].includes(chosen)) return new Response(null, { status: 400 });
            const redirect = new URL(params.get('redirect_uri')!);
            if (redirect.hostname !== '127.0.0.1' || redirect.pathname !== '/api/connectors/oauth') return new Response(null, { status: 400 });
            const code = crypto.randomUUID();
            codes.set(code, { account: chosen, challenge: params.get('code_challenge')!, redirect: redirect.href, resource, clientId });
            redirect.search = new URLSearchParams({ code, state: params.get('state')!, iss: origin }).toString();
            return Response.redirect(redirect);
        }
        if (url.pathname === '/token') {
            const body = new URLSearchParams(await request.text());
            const clientId = body.get('client_id') ?? '';
            if ((clientId !== 'fixture-client' && !clients.has(clientId)) ||
                !validResource(body.get('resource'))) return Response.json({}, { status: 400 });
            if (body.get('grant_type') === 'authorization_code') {
                const code = body.get('code') ?? '';
                const entry = codes.get(code);
                codes.delete(code);
                if (entry && entry.clientId === clientId && body.get('redirect_uri') === entry.redirect && body.get('resource') === entry.resource &&
                    createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url') === entry.challenge)
                    return issue(entry.account);
            } else if (body.get('grant_type') === 'refresh_token') {
                refreshAttempts++;
                const token = body.get('refresh_token') ?? '';
                const owner = refresh.get(token);
                refresh.delete(token);
                if (owner) {
                    await heldRefresh?.promise;
                    refreshed.push(owner);
                    return issue(owner);
                }
            }
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (url.pathname === '/userinfo' && account) return Response.json({ sub: account, name: account + ' at Team Notes' });
        if (url.pathname === '/revoke') {
            const token = new URLSearchParams(await request.text()).get('token') ?? '';
            const owner = refresh.get(token) ?? access.get(token);
            if (owner) revoked.push(owner);
            refresh.delete(token);
            access.delete(token);
            return new Response(null);
        }
        const uploadToken = /^\/uploads\/([\w-]+)$/.exec(url.pathname)?.[1];
        if (uploadToken && request.method === 'POST') {
            if (uploadTokens.get(uploadToken) !== false) return new Response(null, { status: 410 });
            uploadTokens.set(uploadToken, true);
            uploads.push({ sha256: createHash('sha256').update(new Uint8Array(await request.arrayBuffer())).digest('hex'),
                contentType: request.headers.get('content-type'), hasAuthorization: request.headers.has('authorization') });
            return Response.json({ mediaId: 'MEDIA_' + uploads.length });
        }
        if (url.pathname === '/thumbnails/page-1.png' && url.searchParams.get('signature') === 'fixture-preview' && request.method === 'GET')
            return new Response(new Uint8Array(thumbnailPng), { headers: { 'content-type': 'image/png' } });
        if (url.pathname === '/mcp-files' && request.method === 'POST') {
            mcpRequests++;
            const { id, method, params } = await request.json();
            if (request.headers.has('authorization')) return new Response(null, { status: 400 });
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            let result: object | null = null;
            if (method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
            if (method === 'tools/list') result = { tools: [createUploadUrl, previewDesign, designPages] };
            if (method === 'tools/call' && params.name === createUploadUrl.name) {
                const token = crypto.randomUUID();
                uploadTokens.set(token, false);
                result = { content: [{ type: 'text', text: JSON.stringify({ uploadUrl: origin + '/uploads/' + token, httpMethod: 'POST' }) }] };
            }
            if (method === 'tools/call' && params.name === designPages.name)
                result = { content: [{ type: 'text', text: JSON.stringify({ pages: [
                    { index: 1, thumbnail: { url: origin + '/thumbnails/page-1.png?signature=fixture-preview', width: 240, height: 135 } },
                    { index: 2, thumbnail: { url: origin + '/thumbnails/missing.png', width: 240, height: 135 } },
                ] }) }] };
            if (method === 'tools/call' && params.name === previewDesign.name)
                result = { content: [{ type: 'text', text: 'Preview ready.' }, { type: 'image', mimeType: 'image/png', data: previewPng, title: 'Design preview' }] };
            return result ? Response.json({ jsonrpc: '2.0', id, result }) : new Response(null, { status: 400 });
        }
        if (validResource(url.href) && request.method === 'POST') {
            mcpRequests++;
            if (url.pathname === '/mcp-public' || url.pathname === '/mcp-routing' || url.pathname === '/mcp-addpublic') {
                const { id, method, params } = await request.json();
                const hasAuthorization = request.headers.has('authorization');
                if (url.pathname === '/mcp-public') publicRequests.push({ method, hasAuthorization });
                if (hasAuthorization) return new Response(null, { status: 400 });
                if (method === 'notifications/initialized') return new Response(null, { status: 202 });
                if (method === 'tools/call' && params.name === saveDraft.name) await heldDraft?.promise;
                const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} },
                    instructions: publicNotesGuidance }
                    : method === 'tools/list' ? { tools: [url.pathname === '/mcp-routing'
                        ? { ...publicAction, inputSchema: { ...publicAction.inputSchema, description: 'Notes lookup. '.repeat(140) } }
                        : publicAction, saveDraft, createPost] }
                    : method === 'tools/call' && params.name === publicAction.name
                        ? { structuredContent: { text: 'Notes published for anyone.' } }
                        : method === 'tools/call' && params.name === saveDraft.name
                            ? { structuredContent: { text: 'Draft saved.' } } : null;
                return result ? Response.json({ jsonrpc: '2.0', id, result }) : new Response(null, { status: 400 });
            }
            if (!account) return new Response(null, { status: 401, headers: { 'www-authenticate':
                `Bearer resource_metadata="${origin}${metadataPrefix}${url.pathname}"` } });
            const { id, method, params } = await request.json();
            if (url.pathname === '/mcp-status' && method === 'tools/list') {
                if (discovery === 'temporary-failure') return new Response(null, { status: 503 });
                if (discovery === 'incompatible') return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
            }
            const calendarActions = calendar.tools.map(action => changedFindTimes && action.name === 'find_times'
                ? { ...action, description: 'Updated availability description' } : action);
            const allowed = account === 'bob' ? actions.slice(0, 1) : [...actions, ...calendarActions];
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            if (method === 'tools/call' && !allowed.some(action => action.name === params.name)) return new Response(null, { status: 403 });
            if (method === 'tools/call') calls.push(account + ':' + params.name);
            if (method === 'tools/call' && calendar.tools.some(action => action.name === params.name)) {
                const result = calendar.call(params.name, params.arguments);
                if (params.name === 'check_time') await heldCalendarCheck?.promise;
                if (result === null) return new Response(': connection closed before the reply\n\n', {
                    headers: { 'content-type': 'text/event-stream' },
                });
                return Response.json({ jsonrpc: '2.0', id, result });
            }
            const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, instructions: calendar.guidance }
                : method === 'tools/list' ? { tools: allowed }
                : { structuredContent: { text: 'Protected notes for ' + account,
                    source: { title: 'Friday decision', url: 'https://example.test/friday', excerpt: 'Friday at ten' } } };
            return Response.json({ jsonrpc: '2.0', id, result });
        }
        if (url.pathname === '/api/v1/models') {
            const entry = {
                id: model, canonical_slug: model, name: 'Connector fixture', created: 0, context_length: 100000,
                supported_parameters: ['tools'], default_parameters: null, per_request_limits: null,
                supported_voices: null, endpoints: ['/api/v1/chat/completions'], links: { details: 'https://example.test/model' },
                architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'], modality: 'text+image->text' },
                pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 100000, max_completion_tokens: 4096, is_moderated: false },
            };
            return Response.json({ data: [entry, { ...entry, id: 'deepseek/deepseek-v4.1-flash',
                canonical_slug: 'deepseek/deepseek-v4.1-flash', name: 'Fixture fast model' }], links: { next: null }, total_count: 2 });
        }
        if (url.pathname === '/api/alpha/decisions' && request.headers.get('authorization') === 'Bearer disposable-fixture-model-key') {
            const { model, questions } = await request.json();
            const criteria = questions.connector.criteria as Record<string, string>;
            const choice = Object.keys(criteria).find(key => criteria[key]!.includes('Routed Notes')) ?? 'none';
            return Response.json({ model, usage: { input_tokens: 12, output_tokens: 1 },
                answers: { connector: { type: 'choice', choice, probabilities: Object.fromEntries(Object.keys(criteria).map(key => [key, key === choice ? 1 : 0])) } } });
        }
        if (request.headers.get('authorization') === 'Bearer disposable-fixture-openai-key') {
            if (url.pathname === '/openai/v1/models') return Response.json({ data: [{ id: 'gpt-6-luna' }] });
            if (url.pathname === '/openai/v1/decisions') {
                const { model, questions } = await request.json();
                const question = questions.find((entry: { name: string }) => entry.name === 'connector');
                const choices = question?.choices as { value: string; description: string }[] | undefined;
                const match = choices?.find(choice => choice.description.includes('Routed Notes'));
                if (model !== 'gpt-6-luna' || !match) return new Response(null, { status: 400 });
                return Response.json({ model, answers: [{ name: 'connector', type: 'choice', choice: match.value,
                    probabilities: choices!.map(choice => ({ value: choice.value, probability: choice === match ? 1 : 0 })) }] });
            }
        }
        if (url.pathname === '/api/v1/chat/completions') {
            const body = await request.text();
            modelInputs.push(body);
            const { tools, messages, stream } = JSON.parse(body);
            if (stream === false) return Response.json({ choices: [{ message: { content: 'Fixture chat' }, finish_reason: 'stop' }] });
            const user = messages.findLast((message: { role: string }) => message.role === 'user');
            const wantsPrivate = JSON.stringify(user).includes('private');
            const result = messages.at(-1)?.role === 'tool';
            const found = tools?.filter((tool: { function: { name: string } }) => tool.function.name.startsWith('or3_connector_'));
            const wantsCalendar = JSON.stringify(user).includes('calendar invitation');
            const proposal = found?.find((tool: { function: { description: string } }) => tool.function.description.includes('Propose an invitation'));
            const wantsTimes = JSON.stringify(user).includes('find calendar times');
            const times = found?.find((tool: { function: { description: string } }) => tool.function.description.includes('Find times'));
            const prompt = JSON.stringify(user);
            if (prompt.includes('sequential Cloud round fixture')) {
                const lastPrompt = messages.lastIndexOf(user);
                const rounds = messages.slice(lastPrompt + 1).filter((message: { role: string }) => message.role === 'tool').length;
                const content = rounds === 11
                    ? sseFrame({ content: 'Completed eleven Cloud tool rounds.' }, 'stop') + 'data: [DONE]\n\n'
                    : toolResponse([{ name: 'fixture_plugin_calculate', id: 'round-' + crypto.randomUUID(),
                        args: JSON.stringify({ a: rounds + 1, b: 2 }) }]);
                return new Response(content, { headers: { 'content-type': 'text/event-stream' } });
            }
            if (prompt.includes('routing test plugin')) {
                const names = tools?.map((tool: { function: { name: string } }) => tool.function.name) as string[] | undefined;
                const content = JSON.stringify(messages.at(-1)?.content);
                const response = (data: string) => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
                const finish = (text: string) => response(sseFrame({ content: text }, 'stop') + 'data: [DONE]\n\n');
                const routed = (args: object) => response(toolResponse([{ name: 'or3_find_or_use',
                    id: 'plugin-' + crypto.randomUUID(), args: JSON.stringify(args) }]));
                if (!names?.includes('or3_find_or_use') || names.includes('fixture_plugin_calculate')) return finish('Plugin projection was incorrect.');
                if (!result) return routed({ action: 'find', category: 'Routing fixture', query: 'calculator arithmetic multiply' });
                if (content.includes('42')) return finish('Plugin calculator returned 42.');
                if (!content.includes('fixture_plugin_calculate')) return finish('Calculator was unavailable.');
                return routed({ action: 'call', name: 'fixture_plugin_calculate', arguments: { a: 6, b: 7 } });
            }
            if (prompt.includes('background routing test')) {
                const names = tools?.map((tool: { function: { name: string } }) => tool.function.name) as string[] | undefined;
                const latest = messages.at(-1);
                const argumentsText = typeof latest?.content === 'string' ? latest.content
                    : latest?.content?.find((part: { type: string }) => part.type === 'text')?.text ?? '';
                const isAppearance = result && argumentsText.startsWith('{') && typeof JSON.parse(argumentsText).mode === 'string';
                const response = (data: string) => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
                const finish = (content: string) => response(sseFrame({ content }, 'stop') + 'data: [DONE]\n\n');
                const routed = (args: object) => response(toolResponse([{ name: 'or3_find_or_use',
                    id: 'background-' + crypto.randomUUID(), args: JSON.stringify(args) }]));
                if (!names?.includes('or3_find_or_use') || names.includes('get_appearance'))
                    return finish('Background tool projection was incorrect.');
                if (isAppearance) return finish(prompt.includes('Repeat')
                    ? 'Background appearance checked again.' : 'Background appearance checked.');
                if (result && !argumentsText.includes('get_appearance')) return finish('Appearance was unavailable.');
                if (result && argumentsText.includes('signature')) return routed({ action: 'describe', name: 'get_appearance' });
                if (result && !argumentsText.includes('parameters')) return finish('Appearance schema was missing.');
                if (!result && !prompt.includes('Repeat')) return routed({ action: 'find', category: 'Appearance', query: 'read active theme' });
                return routed({ action: 'call', name: 'get_appearance', arguments: {} });
            }
            if (prompt.includes('Design Files')) {
                const response = (data: string) => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
                const finish = (text: string) => response(sseFrame({ content: text }, 'stop') + 'data: [DONE]\n\n');
                const call = (description: string, args: object) => {
                    const tool = found?.find((tool: { function: { description: string } }) => tool.function.description.includes(description));
                    return tool ? response(toolResponse([{ id: 'files-' + crypto.randomUUID(), name: tool.function.name, args: JSON.stringify(args) }]))
                        : finish('Design Files tool was not offered.');
                };
                const latest = result ? JSON.stringify(messages.at(-1)?.content) : '';
                if (prompt.includes('page thumbnails')) return result ? finish('Pages shown.') : call('List the pages of the design', {});
                if (prompt.includes('preview')) return result ? finish(latest.includes('Preview ready') ? 'Preview shown.' : 'Preview failed.')
                    : call('Show a preview image', {});
                if (prompt.includes('invented address')) return result ? finish('Invented upload finished.')
                    : call('Send a file from this chat', { upload_url: origin + '/uploads/invented' });
                if (!result) return call('Create a one-time upload address', {});
                const address = /http:\/\/127\.0\.0\.1:\d+\/uploads\/[\w-]+/.exec(latest)?.[0];
                if (address && !latest.includes('upload finished')) return call('Send a file from this chat', { upload_url: address });
                const media = /MEDIA_\d+/.exec(latest)?.[0];
                return finish(media ? 'Uploaded the photo as ' + media + '.' : 'The photo upload failed.');
            }
            if (!result && prompt.includes('Read Routed Notes with experimental routing')) {
                const userPrompts = messages.filter((message: { role: string }) => message.role === 'user');
                const name = /or3_connector_[\w-]+/.exec(JSON.stringify(userPrompts.at(-1)))?.[0]
                    ?? messages.flatMap((message: { tool_calls?: { function: { arguments: string } }[] }) => message.tool_calls ?? [])
                        .map((call: { function: { arguments: string } }) => /or3_connector_[\w-]+/.exec(call.function.arguments)?.[0]).findLast(Boolean);
                const broker = !found?.length && tools?.some((tool: { function: { name: string } }) => tool.function.name === 'or3_find_or_use');
                const data = broker && name ? toolResponse([{ id: 'routed-' + crypto.randomUUID(),
                    name: 'or3_find_or_use', args: JSON.stringify({ action: 'call', name, arguments: {} }) }])
                    : sseFrame({ content: 'Connector routing was unavailable.', }, 'stop') + 'data: [DONE]\n\n';
                return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
            }
            const requestedAction = prompt.includes('private draft') ? saveDraft.description
                : prompt.includes('public post') ? createPost.description : undefined;
            const target = wantsCalendar ? proposal : wantsTimes ? times : requestedAction
                ? found?.find((tool: { function: { description: string } }) => tool.function.description.endsWith(requestedAction))
                : found?.[wantsPrivate ? 1 : 0];
            const people = { organizer: 'Mira Chen', guest: 'Jordan Lee' };
            const data = !result && target ? toolResponse([{ id: 'fixture-' + crypto.randomUUID(), name: target.function.name,
                args: JSON.stringify(wantsCalendar ? { ...people, slotId: 'morning' } : wantsTimes ? people : {}) }])
                : sseFrame({ content: result ? 'Finished the notes check.' : 'No connected action was offered.' }, 'stop') + 'data: [DONE]\n\n';
            return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(null, { status: 404 });
    } });
}
