import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page, type TestInfo } from '@playwright/test';

export async function openCalendarMember(options: {
    browser: Browser;
    owner: Page;
    origin: string;
    workspaceId: string;
}) {
    const { browser, owner, origin, workspaceId } = options;
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 920 }, colorScheme: 'light' });
    try {
        const member = await context.newPage();
        const cloudHeaders = { origin, 'x-or3-cloud-intent': 'mutation' };
        const password = 'DisposableWorkspaceCalendar!123';
        const registered = await member.request.post('/api/basic-auth/register', {
            headers: cloudHeaders,
            data: { email: `calendar-member-${randomUUID()}@example.test`, password, confirmPassword: password },
        });
        expect(registered.ok(), await registered.text()).toBe(true);
        const { session: identity } = await (await member.request.get('/api/auth/session')).json();
        const enrolled = await owner.request.post('/api/admin/workspace/members/upsert', {
            headers: { origin, 'x-or3-admin-intent': 'admin' },
            data: { workspaceId, emailOrProviderId: identity.providerUserId, provider: 'basic-auth', role: 'editor' },
        });
        expect(enrolled.ok(), await enrolled.text()).toBe(true);
        const switched = await member.request.post('/api/workspaces/active', { headers: cloudHeaders, data: { id: workspaceId } });
        expect(switched.ok(), await switched.text()).toBe(true);
        const session = await (await member.request.get('/api/auth/session')).json();
        expect(session).toMatchObject({ session: { workspace: { id: workspaceId }, role: 'editor' }, workspaceHome: { canEdit: false } });
        await member.addLocatorHandler(member.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
        return member;
    } catch (error) {
        await context.close();
        throw error;
    }
}

export async function checkCalendarMember(member: Page, info: TestInfo, ownerPrivateEvent: string) {
    await member.goto('/chat', { waitUntil: 'domcontentloaded' });
    const agenda = member.getByRole('region', { name: 'Calendar', exact: true }).last();
    const previous = agenda.getByRole('button', { name: 'Previous month' });
    await expect(previous).toBeVisible({ timeout: 30_000 });
    // The owner selected the shared meeting in the preceding month before adding their private entry.
    await previous.click();
    await agenda.getByRole('button', { name: /· Team planning$/ }).click();
    await expect(agenda.getByText('Team planning', { exact: true })).toBeVisible();
    await expect(member.getByText(ownerPrivateEvent, { exact: false })).toHaveCount(0);
    await expect(member.getByRole('button', { name: 'Customize start screen', exact: true })).toHaveCount(0);
    const path = info.outputPath('13-member-calendar.png');
    await member.screenshot({ path, animations: 'disabled', style: '[id^="nuxt-devtools"], nuxt-devtools-frame { display: none !important; }' });
    await info.attach('13-member-calendar', { path, contentType: 'image/png' });
}

export async function checkDisabledCalendarMember(member: Page) {
    await member.goto('/chat', { waitUntil: 'domcontentloaded' });
    const home = member.getByRole('region', { name: 'Workspace start screen' });
    await expect(home.getByRole('heading', { name: 'Team calendar', exact: true })).toBeVisible();
    await expect(member.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect(home.getByRole('region', { name: 'Calendar', exact: true })).toHaveCount(0);
    await expect(home.getByText('Widget unavailable', { exact: true })).toHaveCount(0);
    await expect(member.getByRole('button', { name: /^(?:Customize start screen|Replace unavailable widget|Remove unavailable widget)$/ })).toHaveCount(0);
}
