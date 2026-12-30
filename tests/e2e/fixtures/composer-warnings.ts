import { expect, type Page } from '@playwright/test';

export async function openComposerWarnings(page: Page) {
    const trigger = page.getByRole('button', { name: /^(Chat warnings|Attachment compatibility)$/ });
    await expect(trigger).toBeVisible();
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
}
