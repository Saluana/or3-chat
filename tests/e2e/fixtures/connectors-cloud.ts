import { createHash } from 'node:crypto';
import { createCalendarFixture } from './connectors-calendar';
import { sseFrame, toolResponse } from './chat-tool-script';

export function startCloudConnectorFixture(control: string, vault: (action: string, userId: string, workspaceId: string, id: string) => Promise<unknown>) {
    const calendar = createCalendarFixture();
    const codes = new Map<string, { account: string; challenge: string; redirect: string; resource: string }>();
    const access = new Map<string, string>();
    const refresh = new Map<string, string>();
    const secrets: string[] = [];
    const calls: string[] = [];
    const refreshed: string[] = [];
    let refreshAttempts = 0;
    let mcpRequests = 0;
    let heldRefresh: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let heldCalendarCheck: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let discovery = 'ready';
    let changedFindTimes = false;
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
        const account = access.get(authorization) ?? (authorization === 'fixture-pasted-key-cloud-2026' ? 'key-member' : undefined);
        if (url.pathname === '/control' && request.headers.get('x-fixture-control') === control) {
            const action = url.searchParams.get('action');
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
            if (action === 'calendar-definition') {
                changedFindTimes = url.searchParams.get('changed') === 'true';
                return Response.json(true);
            }
            if (action === 'calendar-hint') {
                await calendar.configure(new Request(url, { method: 'POST',
                    body: JSON.stringify({ wrongWriteHint: url.searchParams.get('readOnly') === 'true' }) }));
                return Response.json(true);
            }
            if (action && !action.startsWith('expire')) return Response.json(await vault(action,
                url.searchParams.get('user') ?? '', url.searchParams.get('workspace') ?? '', url.searchParams.get('id') ?? ''));
            return Response.json({ calls, calendarCalls: calendar.calls, bookings: calendar.bookings.length, mcpRequests, refreshed, refreshAttempts, revoked, secrets, modelLeaked: modelInputs.some(input => secrets.some(secret => input.includes(secret))) });
        }
        const metadataPrefix = '/.well-known/oauth-protected-resource';
        const metadataResource = origin + url.pathname.slice(metadataPrefix.length);
        if (url.pathname.startsWith(metadataPrefix) && validResource(metadataResource))
            return Response.json({ resource: metadataResource, authorization_servers: [origin], scopes_supported: ['notes.read'] });
        if (url.pathname === '/.well-known/oauth-authorization-server')
            return Response.json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
                revocation_endpoint: origin + '/revoke', userinfo_endpoint: origin + '/userinfo',
                token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
                authorization_response_iss_parameter_supported: true });
        if (url.pathname === '/authorize') {
            const params = url.searchParams;
            const resource = params.get('resource');
            if (params.get('client_id') !== 'fixture-client' || !validResource(resource) ||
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
            codes.set(code, { account: chosen, challenge: params.get('code_challenge')!, redirect: redirect.href, resource });
            redirect.search = new URLSearchParams({ code, state: params.get('state')!, iss: origin }).toString();
            return Response.redirect(redirect);
        }
        if (url.pathname === '/token') {
            const body = new URLSearchParams(await request.text());
            if (body.get('client_id') !== 'fixture-client' || !validResource(body.get('resource'))) return Response.json({}, { status: 400 });
            if (body.get('grant_type') === 'authorization_code') {
                const code = body.get('code') ?? '';
                const entry = codes.get(code);
                codes.delete(code);
                if (entry && body.get('redirect_uri') === entry.redirect && body.get('resource') === entry.resource &&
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
        if (validResource(url.href) && request.method === 'POST') {
            mcpRequests++;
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
            const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
                : method === 'tools/list' ? { tools: allowed }
                : { structuredContent: { text: 'Protected notes for ' + account,
                    source: { title: 'Friday decision', url: 'https://example.test/friday', excerpt: 'Friday at ten' } } };
            return Response.json({ jsonrpc: '2.0', id, result });
        }
        if (url.pathname === '/api/v1/models') return Response.json({ data: [{
            id: model, canonical_slug: model, name: 'Connector fixture', created: 0, context_length: 100000,
            supported_parameters: ['tools'], default_parameters: null, per_request_limits: null,
            supported_voices: null, endpoints: ['/api/v1/chat/completions'], links: { details: 'https://example.test/model' },
            architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
            pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 100000, max_completion_tokens: 4096, is_moderated: false },
        }], links: { next: null }, total_count: 1 });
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
            const proposal = found?.find((tool: { function: { description: string } }) => tool.function.description.startsWith('Propose an invitation'));
            const wantsTimes = JSON.stringify(user).includes('find calendar times');
            const times = found?.find((tool: { function: { description: string } }) => tool.function.description.startsWith('Find times'));
            const target = wantsCalendar ? proposal : wantsTimes ? times : found?.[wantsPrivate ? 1 : 0];
            const people = { organizer: 'Mira Chen', guest: 'Jordan Lee' };
            const data = !result && target ? toolResponse([{ id: 'fixture-' + crypto.randomUUID(), name: target.function.name,
                args: JSON.stringify(wantsCalendar ? { ...people, slotId: 'morning' } : wantsTimes ? people : {}) }])
                : sseFrame({ content: result ? 'Finished the notes check.' : 'No connected action was offered.' }, 'stop') + 'data: [DONE]\n\n';
            return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(null, { status: 404 });
    } });
}
