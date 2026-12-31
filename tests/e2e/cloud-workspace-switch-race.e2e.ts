import { test, expect, type Page } from '@playwright/test';

// Equal counts can hide a thread swap. Read each native database independently
// of the active-workspace resolver and the harness's own pass indicator.
async function expectIsolatedRows(page: Page) {
    const [a, b] = await page.evaluate(() => {
        const read = (workspace: string) => new Promise<{
            threads: IDBValidKey[];
            transfers: Array<{ workspace_id: string; direction: string; state: string }>;
        }>((resolve, reject) => {
            const open = indexedDB.open(`or3-db-${workspace}`);
            open.onupgradeneeded = () => open.transaction?.abort();
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                try {
                    const tx = db.transaction(['current_threads', 'current_file_transfers'], 'readonly');
                    const threads = tx.objectStore('current_threads').getAllKeys();
                    const transfers = tx.objectStore('current_file_transfers').getAll();
                    tx.oncomplete = () => resolve({ threads: threads.result, transfers: transfers.result });
                    tx.onabort = () => reject(tx.error);
                } catch (error) {
                    reject(error);
                } finally {
                    db.close();
                }
            };
        });
        return Promise.all([read('race-a'), read('race-b')]);
    });
    expect(a.threads).toEqual(['race-a-thread-0', 'race-a-thread-1']);
    expect(b.threads).toEqual(['race-b-thread-0', 'race-b-thread-1', 'race-b-thread-2']);
    // Recovery can enqueue a new attempt while the original download settles.
    expect(a.transfers.map(row => row.state)).toContain('done');
    for (const transfer of a.transfers) {
        expect(transfer).toMatchObject({ workspace_id: 'race-a', direction: 'download' });
    }
    expect(b.transfers).toEqual([]);
}

test.describe('Cloud Workspace Switch Race', () => {
    test('standard workspace switching race keeps data isolated and stable', async ({ page }) => {
        await page.goto('/_tests/_test-cloud-workspace-switch-race');
        await page.waitForLoadState('networkidle');

        await page.getByTestId('run-switch-race').click();

        await expect(page.getByTestId('phase')).toHaveText(/^(complete|failed)$/, { timeout: 30000 });
        const phase = await page.getByTestId('phase').innerText();
        if (phase === 'failed') {
            const details = await page.getByTestId('details').innerText();
            const log = await page.getByTestId('race-log').innerText();
            throw new Error(`Workspace race failed: ${details}\n${log}`);
        }
        await expect(page.getByTestId('scenario-pass')).toHaveText('pass');
        await expect(page.getByTestId('switch-count')).toHaveText('24');
        await expect(page.getByTestId('transfer-completed')).toHaveText('true');
        await expect(page.getByTestId('ws-a-threads')).toHaveText('2');
        await expect(page.getByTestId('ws-b-threads')).toHaveText('3');
        await expect(page.getByTestId('invariant-stable-read')).toHaveText('true');
        await expect(page.getByTestId('unhandled-errors')).toHaveText('0');
        await expect(page.getByTestId('db-closed-console-errors')).toHaveText('0');
        await expectIsolatedRows(page);
    });

    test('stress switching does not crash subscriptions or queue processing', async ({ page }) => {
        test.skip(
            process.env.OR3_E2E_STRESS !== 'true',
            'Stress switching requires OR3_E2E_STRESS=true'
        );

        await page.goto('/_tests/_test-cloud-workspace-switch-race');
        await page.waitForLoadState('networkidle');

        await page.getByTestId('run-switch-race-stress').click();

        await expect(page.getByTestId('phase')).toHaveText('complete', { timeout: 30000 });
        await expect(page.getByTestId('scenario-pass')).toHaveText('pass');
        await expect(page.getByTestId('switch-count')).toHaveText('64');
        await expect(page.getByTestId('transfer-completed')).toHaveText('true');
        await expect(page.getByTestId('ws-a-threads')).toHaveText('2');
        await expect(page.getByTestId('ws-b-threads')).toHaveText('3');
        await expect(page.getByTestId('unhandled-errors')).toHaveText('0');
        await expect(page.getByTestId('db-closed-console-errors')).toHaveText('0');
        await expectIsolatedRows(page);
    });
});
