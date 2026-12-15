// Run via thread-render.browser.mjs [port] --check-preview in an isolated browser.
import assert from 'node:assert/strict';

export async function checkPreview(page) {
    const item = n => page.getByRole('complementary', { name: 'Navigation' })
        .getByText('Benchmark chat ' + n, { exact: true });
    const loaded = id => page.waitForFunction(id =>
        window.__or3MultiPaneApi?.panes.value[0]?.threadId === id && location.pathname === '/chat/' + id, id);
    await item(0).click();
    await loaded('render-0');
    const entries = await page.evaluate(() => history.length);

    // Delay only the unbounded ordered reads. The tail, unrelated chats and
    // context queries must run normally, even on machines with very fast IDB.
    await page.evaluate(async () => {
        const db = (await import('/_nuxt/db/client.ts')).getDb();
        const proto = Object.getPrototypeOf(db.messages.toCollection());
        const read = proto.toArray;
        proto.toArray = function (...args) {
            const ctx = this._ctx;
            const hold = window.previewHold;
            const result = read.apply(this, args);
            if (!hold) return result;
            if (ctx.index === 'thread_id' && ctx.range.lower === hold.id) hold.contextReads++;
            if (ctx.index === '[thread_id+index]' && ctx.range.lower[0] === hold.id && ctx.limit === Infinity)
                return result.then(async rows => {
                    await hold.pending;
                    return rows;
                });
            return result;
        };
    });
    const preview = async n => {
        const id = 'render-' + n;
        await page.evaluate(id => {
            let release;
            const pending = new Promise(resolve => { release = resolve; });
            window.previewHold = { id, pending, release, contextReads: 0 };
        }, id);
        await item(n).click();
        await page.waitForFunction(id => window.__or3MultiPaneApi.panes.value[0].historyPreview?.threadId === id
            && history.state.or3ReloadTab?.tabId, id);
    };
    const release = () => page.evaluate(() => window.previewHold.release());
    const promptId = await page.evaluate(async () => {
        const { createPrompt } = await import('/_nuxt/db/prompts.ts');
        return (await createPrompt({ title: 'Preview test prompt' })).id;
    });
    await preview(1);
    await page.locator('[data-msg-id="render-1-199"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Control+k');
    await page.locator('.or3-palette-input').fill('Open system prompts');
    const option = page.getByRole('option').filter({ hasText: 'Open system prompts' });
    await option.waitFor({ state: 'visible' });
    await option.click();
    await page.locator('.or3-palette-input').press('Enter');
    const apply = page.locator('[data-test="system-prompts-use"]');
    await apply.click({ timeout: 5000 });
    await apply.filter({ hasText: 'Selected for chat' }).waitFor({ timeout: 4000 });
    const promptTargets = () => page.evaluate(async () => {
        const { getThreadSystemPrompt } = await import('/_nuxt/db/threads.ts');
        return Promise.all(['render-0', 'render-1'].map(id => getThreadSystemPrompt(id)));
    });
    // Outlast the context debounce so the previous double read would be observable.
    await page.waitForTimeout(750);
    assert.deepEqual(await promptTargets(), [null, promptId]);
    assert.equal(await page.evaluate(() => window.previewHold.contextReads), 0);
    assert.equal(await page.evaluate(() => history.length), entries);
    await release();
    await loaded('render-1');
    await page.waitForFunction(() => window.previewHold.contextReads === 1);
    assert.deepEqual(await promptTargets(), [null, promptId]);
    assert.equal(await page.evaluate(() => history.length), entries + 1);
    await page.keyboard.press('Escape');
    await page.goBack();
    await loaded('render-0');
    console.log('Prompt target, deferred context read and single-step Back passed');

    await preview(2);
    const active = page.locator('.workspace-pane-cached-view:not(.workspace-pane-cached-hidden) main.chat-container-root');
    await active.getByLabel('Branch conversation', { exact: true }).last().evaluate(button => button.click());
    await page.waitForFunction(() => {
        const id = window.__or3MultiPaneApi.panes.value[0].threadId;
        return id && !id.startsWith('render-');
    });
    const forkId = await page.evaluate(async () => {
        const db = (await import('/_nuxt/db/client.ts')).getDb();
        return (await db.threads.where('parent_thread_id').equals('render-2').first())?.id;
    });
    assert.ok(forkId);
    await loaded(forkId);
    await release();
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.__or3MultiPaneApi.panes.value[0].threadId), forkId);
    console.log('Branch navigation survives the old read completing');

    await preview(3);
    await page.waitForTimeout(500);
    assert.ok(await page.evaluate(() => history.state.or3ReloadTab?.tabId));
    await page.reload();
    await page.waitForFunction(() => window.__OR3_APP_INIT_FIRED__);
    await loaded('render-3');
    console.log('Reload during preview restores the incoming chat');
}
