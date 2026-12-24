import { test, expect } from '@playwright/test';
import { startAgent } from './agent';
import { cloudInvitation, cloudAgentsState, cloudTurn } from '../../../shared/mcp/cloud-agents';

test('one signed-in Basic Auth owner grants two isolated inboxes', async ({ request, baseURL }) => {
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
            const invite = cloudInvitation.parse(await (await request.post(api, { headers, data: { name, provider: 'grok' } })).json());
            const path = api + '/' + invite.agent.id;
            const start = await request.get(agent.authorizationUrl, { maxRedirects: 0, headers: { accept: 'text/html' } });
            expect(start.status()).toBe(303);
            const uid = new URL(start.headers().location!, origin).searchParams.get('uid');
            const wrong = await request.post(api + '/consent', { headers, data: { uid, code: 'bad' } });
            expect(wrong.status()).toBe(400);
            const consent = await request.post(api + '/consent', { headers, data: { uid, code: invite.code.toLowerCase().replace(/^(.{4})/, '$1-') } });
            expect(consent.status()).toBe(200);
            const { challenge, redirect } = await consent.json() as { challenge: string; redirect: string };
            const finish = await request.get(redirect);
            expect(finish.status()).toBe(200);
            expect((await request.post(path + '/confirm', { headers, data: { challenge } })).status()).toBe(200);
            const routine = await request.put(path + '/routine', { headers, data: { url: agent.routineUrl, key: agent.routineKey } });
            expect(routine.status()).toBe(200);
            await agent.answer();
            expect((await list()).agents.find(g => g.id === invite.agent.id)?.status).toBe('active');
            if (previous) await agent.assertDenied(previous);
            const send = await request.post(path + '/turns', { headers, data: { clientId: 'first', text: 'fixture' } });
            expect(send.status()).toBe(200);
            previous = cloudTurn.parse(await send.json()).requestId;
            await agent.answer('done');
            expect(cloudTurn.parse(await (await request.get(path + '/turns/first')).json()).state).toBe('replied');
        } finally { await agent.close(); }
    }
    expect((await list()).agents.filter(a => a.status === 'active')).toHaveLength(2);
});
