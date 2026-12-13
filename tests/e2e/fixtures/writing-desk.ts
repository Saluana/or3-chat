import { expect, type Page, type TestInfo } from '@playwright/test';

const common = ['documents.read', 'documents.write', 'network.http', 'settings.read', 'settings.write'];
const workbench = { id: 'or3.prompt-workbench', name: 'Prompt Workbench', permissions: [...common, 'storage.read', 'storage.write'] };
const utilities = { id: 'or3.document-utilities', name: 'Document Utilities', permissions: common };

export async function listWritingDesk(owner: Page, info: TestInfo, approve: (page: Page, id: string) => Promise<void>,
    offers: (page: Page) => Promise<unknown[]>) {
    await owner.setViewportSize({ width: 1440, height: 900 });
    await owner.getByRole('button', { name: 'Included versions' }).click();
    const installed = [];
    for (const { id, name, permissions } of [workbench, utilities]) {
        const releaseId = 'rel_' + id + '_1.0.0';
        const row = owner.locator('[data-pro-release="' + releaseId + '"]');
        const response = owner.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/shop/marketplace/' + id);
        await row.getByRole('button', { name: /Save for review/ }).click();
        const review = await (await response).json();
        expect(review).toMatchObject({ pluginId: id, releaseId, permissions, access: { kind: 'site-pro', releaseId } });
        const panel = owner.getByTestId('shop-add-review');
        await expect(panel).toContainText(name);
        await expect(panel).toContainText('GPL-3.0-or-later');
        await expect(panel.getByTestId('shop-permissions').getByRole('listitem')).toHaveCount(permissions.length);
        const free = panel.getByRole('button', { name: 'Free', exact: true });
        await free.click();
        await expect(free).toHaveAttribute('aria-pressed', 'true');
        const dialog = owner.getByRole('dialog');
        await expect(dialog.getByRole('checkbox', { name: /I approve this version for this site/ })).not.toBeChecked();
        await expect(dialog.getByRole('button', { name: 'Add to Shop' })).toBeDisabled();
        expect(await offers(owner)).toHaveLength(installed.length);
        await owner.screenshot({ path: info.outputPath(id + '-review.png') });
        await approve(owner, releaseId);
        installed.push({ pluginId: id, problem: null, offer: { listed: true, terms: { kind: 'free' } },
            release: { releaseId, packageTreeSha256: review.packageTreeSha256 } });
        const listed = await offers(owner);
        expect(listed).toHaveLength(installed.length);
        for (const item of installed) expect(listed).toContainEqual(expect.objectContaining({
            ...item, offer: expect.objectContaining(item.offer), release: expect.objectContaining(item.release),
        }));
    }
    await owner.screenshot({ path: info.outputPath('installed.png') });
}

export async function useWritingDesk(page: Page, info: TestInfo) {
    const view = page.getByTestId('portable-plugin-view').filter({ visible: true });
    const button = (name: string) => view.getByRole('button', { name, exact: true });
    async function open({ id, name }: typeof workbench) {
        await page.goto('/chat?dashboard=shop&plugin=' + id);
        const pane = page.getByTestId('shop-pane');
        const action = (label: string) => pane.getByRole('button', { name: label + ': ' + name, exact: true });
        await expect(action('Get')).toBeVisible({ timeout: 60_000 });
        await action('Get').click();
        await expect(action('Open')).toBeVisible({ timeout: 30_000 });
        await action('Open').click();
        await expect(view).toBeVisible({ timeout: 30_000 });
    }
    await open(workbench);
    const template = view.getByLabel('Prompt template');
    await expect(template).toHaveValue('');
    await expect(button('Run with AI')).toHaveCount(0);
    await template.fill('Edit for clarity: {{draft}}');
    await button('Update preview').click();
    await view.getByLabel('draft', { exact: true }).fill('We will meet on Monday.');
    await button('Update preview').click();
    await expect(view.getByRole('group', { name: 'Prompt' })).toContainText('Edit for clarity: We will meet on Monday.');
    await view.getByLabel('Preset name').fill('Clarity');
    await button('Save preset').click();
    await expect(button('Load Clarity')).toBeVisible();
    await page.screenshot({ path: info.outputPath('clarity.png') });

    await open(utilities);
    await view.getByLabel('Selected content').fill('# Meeting\nWe will meet on Monday. Bring notes.');
    await expect(view.getByLabel('Transformation')).toContainText('Outline (offline)');
    await button('Transform').click();
    const bullets = ['Meeting', 'We will meet on Monday.'];
    await expect(view.locator('.or3-plugin-markdown li')).toHaveText(bullets);
    await button('Create document').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('outline.png') });
    await button('Create document').click();
    await expect(page).toHaveURL(/\/docs\/[^/?]+/, { timeout: 30_000 });
    await expect(page.locator('.ProseMirror:visible li')).toHaveText(bullets, { timeout: 30_000 });
    await page.screenshot({ path: info.outputPath('document.png') });
}
