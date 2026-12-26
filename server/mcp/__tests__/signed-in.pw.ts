import { test, expect } from '@playwright/test';
import { startAgent } from './agent';
import { cloudInvitation, cloudAgentsState, cloudTurn } from '../../../shared/mcp/cloud-agents';

test('one signed-in Basic Auth owner grants two isolated inboxes', async ({ request, baseURL }) => {
    const dot = process.env.OR3_MCP_DOT_ENABLED === 'true';
    const origin = baseURL!;
    const headers = { origin, 'x-or3-cloud-intent': 'mutation', 'x-or3-agents-intent': 'link' };
    const login = await request.post('/api/basic-auth/sign-in', { headers, data: {
        email: process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL, password: process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD,
    } });
    expect(login.status()).toBe(200);
    const api = '/api/agents/cloud';
    const list = async () => cloudAgentsState.parse(await (await request.get(api)).json());
    expect((await list()).unavailable).toBeUndefined();
    let previous = '';
    for (const name of ['one','two']) {
        const agent = await startAgent(origin);
        try {
            const invite = dot ? undefined : cloudInvitation.parse(await (await request.post(api, { headers, data: { name, provider: 'grok' } })).json());
            const start = await request.get(agent.authorizationUrl, { maxRedirects: 0, headers: { accept: 'text/html' } });
            expect(start.status()).toBe(303);
            const uid = new URL(start.headers().location!, origin).searchParams.get('uid');
            const wrong = await request.post(api + '/consent', { headers, data: { uid, code: 'bad' } });
            expect(wrong.status()).toBe(400);
            const { session } = await (await request.get('/api/auth/session')).json() as {
                session: { user: { id: string }; workspace: { id: string } };
            };
            const data = invite ? { uid, code: invite.code.toLowerCase().replace(/^(.{4})/, '$1-') } :
                { uid, name, provider: 'chatgpt', owner: session.user.id, workspace: session.workspace.id };
            if (dot) {
                const mismatch = await request.post(api + '/consent', { headers, data: { ...data, workspace: 'wrong' } });
                expect(mismatch.status()).toBe(403);
            }
            const consent = await request.post(api + '/consent', { headers, data });
            expect(consent.status()).toBe(200);
            const { challenge, redirect } = await consent.json() as { challenge?: string; redirect: string };
            if (dot) {
                expect(challenge).toBeUndefined();
                expect((await request.post(api + '/consent', { headers, data })).ok()).toBe(false);
            }
            const finish = await request.get(redirect);
            expect(finish.status()).toBe(200);
            const matches = (await list()).agents.filter(a => a.name === name);
            expect(matches).toHaveLength(1);
            const id = matches[0]!.id;
            const path = api + '/' + id;
            if (!dot) expect((await request.post(path + '/confirm', { headers, data: { challenge } })).status()).toBe(200);
            const routine = await request.put(path + '/routine', { headers, data: { url: agent.routineUrl, key: agent.routineKey } });
            expect(routine.status()).toBe(dot ? 403 : 200);
            if (dot) {
                expect(matches[0]!.provider).toBe('chatgpt');
                await agent.subscribe();
                await agent.subscribe();
            }
            await agent.answer();
            expect((await list()).agents.find(g => g.id === id)?.status).toBe('active');
            if (previous) await agent.assertDenied(previous);
            const send = await request.post(path + '/turns', { headers, data: { clientId: 'first', text: 'fixture' } });
            expect(send.status()).toBe(200);
            previous = cloudTurn.parse(await send.json()).requestId;
            await agent.answer('done');
            expect(cloudTurn.parse(await (await request.get(path + '/turns/first')).json()).state).toBe('replied');
            if (dot) {
                await agent.unsubscribe();
                await agent.unsubscribe();
                expect((await list()).agents.find(g => g.id === id)?.delivery).toEqual({ kind: 'events', ready: false });
                await agent.subscribe();
            }
        } finally { await agent.close(); }
    }
    expect((await list()).agents.filter(a => a.status === 'active')).toHaveLength(2);
});
