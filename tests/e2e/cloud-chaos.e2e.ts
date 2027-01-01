import { test, expect } from '@playwright/test';

test.describe('Cloud Chaos', () => {
    test.skip(
        process.env.OR3_E2E_STRESS !== 'true',
        'Chaos tests require OR3_E2E_STRESS=true'
    );

    test('intermittent adapter failures recover without corruption', async ({ page }) => {
        await page.goto('/_tests/_test-cloud-chaos');
        await page.waitForLoadState('networkidle');

        await page.getByTestId('chaos-reset').click();
        // This seed retries the first operation and drains the batch without tripping the circuit.
        await page.getByTestId('chaos-seed').fill('1');
        await page.getByTestId('failure-rate').fill('25');
        await page.getByTestId('chaos-run-batch').click();

        const log = page.getByTestId('chaos-log');
        await expect(log).toContainText('Batch completed');
        await expect(page.getByTestId('circuit-state')).toHaveText('closed');
        await expect(page.getByTestId('queue-remaining')).toHaveText('0');
        await expect(page.getByTestId('processed-count')).toHaveText('12');
        await expect(page.getByTestId('retry-count')).toHaveText(/^[1-9]\d*$/);
        await expect(page.getByTestId('failed-count')).toHaveText(await page.getByTestId('retry-count').innerText());
        await expect(page.getByTestId('integrity-pass')).toHaveText('true');
        const processed = Array.from((await log.innerText()).matchAll(/Processed (op-\d+) on attempt/g), match => match[1]);
        expect(processed).toEqual(Array.from({ length: 12 }, (_, index) => `op-${index + 1}`));
    });

    test('circuit opens under sustained failure and reset returns to healthy baseline', async ({ page }) => {
        await page.goto('/_tests/_test-cloud-chaos');
        await page.waitForLoadState('networkidle');

        await page.getByTestId('failure-rate').fill('100');
        await page.getByTestId('chaos-run-batch').click();

        await expect(page.getByTestId('circuit-state')).toHaveText('open');
        await expect(page.getByTestId('processed-count')).toHaveText('0');
        await expect(page.getByTestId('failed-count')).toHaveText('3');
        await expect(page.getByTestId('retry-count')).toHaveText('2');
        await expect(page.getByTestId('queue-remaining')).toHaveText('11');
        await expect(page.getByTestId('chaos-log')).toContainText('Batch halted due to open circuit');

        await page.getByTestId('chaos-reset').click();

        await expect(page.getByTestId('circuit-state')).toHaveText('closed');
        await expect(page.getByTestId('processed-count')).toHaveText('0');
        await expect(page.getByTestId('failed-count')).toHaveText('0');
        await expect(page.getByTestId('retry-count')).toHaveText('0');
        await expect(page.getByTestId('queue-remaining')).toHaveText('12');

        await page.getByTestId('failure-rate').fill('0');
        await page.getByTestId('chaos-run-batch').click();
        await expect(page.getByTestId('processed-count')).toHaveText('12');
        await expect(page.getByTestId('queue-remaining')).toHaveText('0');
        await expect(page.getByTestId('failed-count')).toHaveText('0');
        await expect(page.getByTestId('retry-count')).toHaveText('0');
        await expect(page.getByTestId('circuit-state')).toHaveText('closed');
    });
});
