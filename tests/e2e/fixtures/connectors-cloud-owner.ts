import { randomUUID } from 'node:crypto';
import { expect, request, type Page } from '@playwright/test';

export async function registerConnectorOwner(page: Page, baseURL: string) {
    // The app keeps its real per-account request limits. Give each journey its
    // own owner so successive reloads and callbacks do not share that allowance.
    const bootstrap = await request.newContext({ baseURL });
    const email = `connector-owner-${randomUUID()}@example.test`;
    const password = 'DisposableConnectors!123';
    const mutation = { origin: baseURL, 'x-or3-cloud-intent': 'mutation' };
    const admin = { origin: baseURL, 'x-or3-admin-intent': 'admin' };
    try {
        const login = await bootstrap.post('/api/basic-auth/sign-in', {
            headers: mutation, data: { email: 'connectors-owner@example.test', password },
        });
        expect(login.ok(), await login.text()).toBe(true);
        const session = await bootstrap.get('/api/auth/session');
        expect(session.ok()).toBe(true);
        const { session: { workspace: { id: workspaceId } } } = await session.json() as { session: { workspace: { id: string } } };
        const adminLogin = await bootstrap.post('/api/admin/auth/login', {
            headers: admin, data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' },
        });
        expect(adminLogin.ok()).toBe(true);
        const invite = await bootstrap.post('/api/admin/workspace/invites/create', {
            headers: admin, data: { email, workspaceId, role: 'owner' },
        });
        expect(invite.ok(), await invite.text()).toBe(true);
        const { invite: { inviteUrl } } = await invite.json() as { invite: { inviteUrl: string } };
        const inviteToken = new URL(inviteUrl, baseURL).searchParams.get('invite');
        const registration = await page.request.post('/api/basic-auth/register', {
            headers: mutation, data: { email, password, confirmPassword: password, inviteToken },
        });
        expect(registration.ok(), await registration.text()).toBe(true);
    } finally { await bootstrap.dispose(); }
    return { email, password };
}
