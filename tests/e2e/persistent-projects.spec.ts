import { expect, test, type Page } from '@playwright/test';
import { zipSync, strToU8 } from 'fflate';
import { writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
test.skip(
    process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true',
    'Requires the production journey harness',
);
// Keep project journeys deterministic and prevent paid auxiliary inference.
test.beforeEach(async ({ page }) => {
    await page.route('https://openrouter.ai/api/alpha/decisions', route => route.fulfill({
        json: { model: 'typesafe/jev-1.14',
            answers: { memory_kind: { type: 'choice', choice: 'uncertain', probabilities: { fact: 0.01, decision: 0.01, uncertain: 0.98 } } },
            usage: { input_tokens: 20, output_tokens: 0 } },
    }));
});
async function openProjectSection(page: Page, section: string) {
    const projects = page.getByRole('region', {
        name: 'Projects',
        exact: true,
    });
    const overview = projects.getByRole('button', {
        name: 'Overview',
        exact: true,
    });
    if (await overview.isVisible()) await overview.click();
    // Knowledge and Memory live in the project actions menu.
    if (section === 'Knowledge' || section === 'Memory') {
        await projects.getByRole('button', { name: /^Project actions for / }).first().click();
        await page.getByRole('button', { name: section, exact: true }).click();
        return;
    }
    await projects.getByRole('button', { name: section, exact: true }).click();
}
async function createProject(page: Page, title: string) {
    await page
        .getByRole('region', { name: 'Projects', exact: true })
        .getByRole('button', { name: 'New project', exact: true })
        .click();
    const dialog = page.getByRole('dialog', {
        name: 'New Project',
        exact: true,
    });
    await dialog.getByPlaceholder('Project title').fill(title);
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(
        page.getByRole('heading', { name: title, exact: true }),
    ).toBeVisible();
}
async function openAllProjects(page: Page) {
    const projects = page.getByRole('region', {
        name: 'Projects',
        exact: true,
    });
    const overview = projects.getByRole('button', {
        name: 'Overview',
        exact: true,
    });
    if (await overview.isVisible()) await overview.click();
    const allProjects = projects.getByRole('button', {
        name: 'All projects',
        exact: true,
    });
    if (await allProjects.isVisible()) {
        await allProjects.click();
        return;
    }
    if (
        await projects
            .getByRole('heading', { name: 'Projects', exact: true })
            .isVisible()
    )
        return;
    const navigation = page.getByRole('complementary', {
        name: 'Navigation',
    });
    await navigation
        .getByRole('button', { name: 'Home', exact: true })
        .first()
        .click();
    await navigation
        .getByRole('button', { name: 'Projects', exact: true })
        .click();
}
async function openNoteComposer(page: Page) {
    await page.getByRole('button', { name: 'Add source', exact: true }).click();
    await page
        .getByRole('button', { name: 'Write a note', exact: true })
        .click();
}
async function projectState(page: Page) {
    return page.evaluate(async () => {
        const messages: any[] = [];
        const checkpoints: any[] = [];
        const sources: any[] = [];
        const memories: any[] = [];
        for (const entry of await indexedDB.databases()) {
            if (!entry.name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(entry.name!);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            for (const table of [
                'messages',
                'chat_request_recoveries',
                'posts',
            ]) {
                const store = `current_${table}`;
                if (!db.objectStoreNames.contains(store)) continue;
                const rows = await new Promise<any[]>((resolve, reject) => {
                    const request = db
                        .transaction(store)
                        .objectStore(store)
                        .getAll();
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                if (table === 'posts') {
                    sources.push(
                        ...rows.filter(
                            (row) =>
                                row.postType === 'or3:project-source' &&
                                !row.deleted,
                        ),
                    );
                    memories.push(
                        ...rows.filter(
                            (row) =>
                                row.postType === 'or3:project-memory' &&
                                !row.deleted,
                        ),
                    );
                } else
                    (table === 'messages' ? messages : checkpoints).push(
                        ...rows.filter(
                            (row) => row.thread_id === 'saffron-project-chat',
                        ),
                    );
            }
            db.close();
        }
        return {
            messages,
            checkpoints,
            sources,
            memories,
            requests: JSON.parse(
                localStorage.getItem('or3:e2e:compaction-requests') ?? '[]',
            ),
        };
    });
}
test.afterEach(async ({ page }, info) => {
    if (info.status === info.expectedStatus) return;
    const path = info.outputPath('failed-project-journey-state.json');
    await writeFile(path, JSON.stringify(await projectState(page), null, 2));
    await info.attach('failed-project-journey-state', {
        path,
        contentType: 'application/json',
    });
});
test('project cards open on the first click and while pinning is pending', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.context().addCookies([
        { name: 'or3_active_theme', value: 'retro', domain: '127.0.0.1', path: '/' },
    ]);
    await page.addInitScript(() => localStorage.setItem('activeTheme', 'retro'));
    await page.goto('/__or3-projects-journey');
    const projects = page.getByRole('region', { name: 'Projects', exact: true });
    await expect(projects).toBeVisible({ timeout: 60000 });
    await createProject(page, 'Clickable project');
    const heading = projects.getByRole('heading', { name: 'Clickable project', exact: true });
    const allProjects = projects.getByRole('button', { name: 'All projects', exact: true });
    const openButton = projects.getByRole('button', { name: 'Clickable project', exact: true });

    // Padding clicks previously hit the styled wrapper without a click handler.
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        for (const edge of ['left', 'top', 'bottom'] as const) {
            await allProjects.click();
            const card = projects.locator('.unified-sb-item').filter({ hasText: 'Clickable project' });
            await card.scrollIntoViewIfNeeded();
            const bounds = (await card.boundingBox())!;
            await page.mouse.click(
                bounds.x + (edge === 'left' ? 5 : bounds.width / 3),
                bounds.y + (edge === 'top' ? 5 : edge === 'bottom' ? bounds.height - 5 : bounds.height / 2),
            );
            await expect(heading).toBeVisible({ timeout: 3000 });
        }
    }
    for (const key of ['Enter', 'Space']) {
        await allProjects.click();
        await openButton.press(key);
        await expect(heading).toBeVisible();
    }
    await allProjects.click();
    await projects.getByRole('button', { name: 'Pin project', exact: true }).click();
    await expect(projects.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
    await expect(projects.getByRole('button', { name: 'Unpin project', exact: true })).toBeVisible();

    // Hold a real storage transaction so pinning cannot finish before opening.
    await page.evaluate(async () => {
        const name = (await indexedDB.databases()).find(entry => entry.name?.startsWith('or3-db'))?.name;
        if (!name) throw new Error('Project database is unavailable.');
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const transaction = db.transaction('current_posts', 'readwrite');
        let held = true;
        const keepAlive = () => {
            const request = transaction.objectStore('current_posts').get('sidebar-navigation-lock');
            request.onsuccess = () => { if (held) keepAlive(); };
        };
        keepAlive();
        const host = window as typeof window & { releaseProjectPin?: () => void };
        host.releaseProjectPin = () => {
            held = false;
            db.close();
            delete host.releaseProjectPin;
        };
    });
    try {
        await projects.getByRole('button', { name: 'Unpin project', exact: true }).click();
        await openButton.click();
        await expect(allProjects).toBeVisible({ timeout: 3000 });
    } finally {
        await page.evaluate(() => {
            (window as typeof window & { releaseProjectPin?: () => void }).releaseProjectPin?.();
        });
    }
    await expect(heading).toBeVisible();
    const screenshot = info.outputPath('project-card-open.png');
    await projects.screenshot({ path: screenshot });
    await info.attach('project-card-open', { path: screenshot, contentType: 'image/png' });
    const receipt = info.outputPath('project-card-click-receipt.json');
    await writeFile(receipt, JSON.stringify({
        firstClickOpens: ['left padding', 'top padding', 'bottom padding'],
        viewportWidths: [1280, 390],
        keyboardOpens: ['Enter', 'Space'],
        pinDoesNotNavigate: true,
        navigationDuringPendingPin: true,
    }, null, 2));
    await info.attach('project-card-click-receipt', { path: receipt, contentType: 'application/json' });
});

test('recent project actions fit inside a narrow sidebar', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.context().addCookies([
        { name: 'or3_active_theme', value: 'blank', domain: '127.0.0.1', path: '/' },
    ]);
    await page.addInitScript(() => {
        localStorage.setItem('activeTheme', 'blank');
        localStorage.setItem('sidebar:width', '320');
        localStorage.setItem('sidebar:width:collapsed', 'false');
    });
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome' }), button => button.click());
    await page.goto('/chat');
    const navigation = page.getByRole('complementary', { name: 'Navigation' });
    await navigation.getByRole('button', { name: 'Projects', exact: true }).click({ timeout: 45000 });
    const name = 'Product development and customer research';
    await createProject(page, name);
    await navigation.getByRole('button', { name: 'Home', exact: true }).first().click();

    const project = navigation.getByRole('button', { name: `Open project ${name}` });
    const actions = navigation.getByRole('button', { name: `Project actions for ${name}` });
    await project.hover();
    await expect(actions).toBeInViewport({ ratio: 1 });
    await actions.click();
    const rename = page.getByRole('button', { name: 'Rename project', exact: true });
    await expect(rename).toBeInViewport();
    const closing = await rename.evaluateHandle(button => {
        const menu = button.closest<HTMLElement>('[role="dialog"]')!;
        const start = menu.getBoundingClientRect();
        const displacement = new Promise<number>(resolve => {
            let max = 0;
            function sample() {
                if (!menu.isConnected) return resolve(max);
                const style = getComputedStyle(menu);
                if (style.visibility === 'visible' && Number(style.opacity) > 0) {
                    const frame = menu.getBoundingClientRect();
                    max = Math.max(max, Math.abs(frame.x - start.x), Math.abs(frame.y - start.y));
                }
                requestAnimationFrame(sample);
            }
            requestAnimationFrame(sample);
        });
        return { displacement };
    });
    await page.getByRole('textbox', { name: 'Message input' }).click();
    await expect(rename).toHaveCount(0);
    expect(await closing.evaluate(frames => frames.displacement)).toBeLessThan(32);
    await closing.dispose();

    const shortcuts = navigation.getByRole('button', { name: /^(Expand|Collapse) .* shortcuts$/ });
    if (await shortcuts.getAttribute('aria-expanded') === 'true') await shortcuts.click();
    await expect(shortcuts).toHaveAttribute('aria-expanded', 'false');
    await project.hover();
    await actions.click();
    await page.getByRole('button', { name: 'New folder', exact: true }).click();
    const folderDialog = page.getByRole('dialog', { name: `New folder in ${name}` });
    await folderDialog.getByRole('textbox', { name: 'Folder name' }).fill('Research notes');
    await folderDialog.getByRole('button', { name: 'Create folder', exact: true }).click();
    await expect(folderDialog).toBeHidden();
    const tree = navigation.getByRole('region', { name: `Project shortcuts for ${name}` });
    await expect(tree.getByRole('treeitem', { name: 'Research notes' })).toBeVisible();

    await navigation.getByRole('button', { name: 'Projects', exact: true }).click();
    await createProject(page, 'Another project');
    await navigation.getByRole('button', { name: 'Home', exact: true }).first().click();
    const projectLinks = navigation.getByRole('button', { name: /^Open project / });
    await expect(projectLinks).toHaveCount(2);
    const unpinnedOrder = await projectLinks.evaluateAll(links => links.map(link => link.getAttribute('aria-label')!));
    const olderName = unpinnedOrder[1]!.slice('Open project '.length);
    const olderProject = navigation.getByRole('button', { name: unpinnedOrder[1], exact: true });
    const olderActions = navigation.getByRole('button', { name: `Project actions for ${olderName}`, exact: true });
    await olderProject.hover();
    await olderActions.click();
    await page.getByRole('button', { name: 'Pin project', exact: true }).click();
    await expect(projectLinks.first()).toHaveAttribute('aria-label', unpinnedOrder[1]!);
    await expect(olderProject).toHaveAccessibleDescription('Pinned project');
    const pinnedShortcut = navigation.getByRole('button', { name: `Expand ${olderName} shortcuts`, exact: true })
        .or(navigation.getByRole('button', { name: `Collapse ${olderName} shortcuts`, exact: true }));
    await expect(pinnedShortcut.locator('.project-icon')).toHaveClass(/i-blank-solar:pin-linear/);
    await olderProject.hover();
    await olderActions.click();
    await page.getByRole('button', { name: 'Unpin project', exact: true }).click();
    await expect(projectLinks.first()).toHaveAttribute('aria-label', unpinnedOrder[0]!);

    await olderProject.hover();
    await olderActions.click();
    await page.getByRole('button', { name: 'Project settings', exact: true }).click();
    const projects = navigation.getByRole('region', { name: 'Projects', exact: true });
    await expect(projects.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(projects.getByRole('textbox', { name: 'Instructions', exact: true })).toBeVisible();
});

test('Projects stays in the sidebar while browsing, creating, pinning and searching', async ({
    page,
}, info) => {
    let clientUrl: string | undefined;
    page.on('request', request => {
        if (/\/db\/client\.ts(?:\?|$)/u.test(request.url())) clientUrl = request.url();
    });
    await page.route(/\/models(?:\?|$)/, (route) =>
        route.fulfill({
            json: {
                data: [
                    {
                        id: 'fixture/sidebar-model',
                        canonical_slug: 'fixture/sidebar-model',
                        name: 'Sidebar test model',
                        created: 1,
                        default_parameters: null,
                        per_request_limits: null,
                        supported_parameters: ['tools'],
                        supported_voices: null,
                        endpoints: ['/api/v1/chat/completions'],
                        links: { details: '/fixture/sidebar-model' },
                        top_provider: {
                            context_length: 32768,
                            max_completion_tokens: 8192,
                            is_moderated: false,
                        },
                        context_length: 32768,
                        architecture: {
                            modality: 'text->text',
                            input_modalities: ['text'],
                            output_modalities: ['text'],
                        },
                        pricing: { prompt: '0', completion: '0' },
                    },
                ],
                links: { next: null },
                total_count: 1,
            },
        }),
    );
    await page.goto('/chat');
    const welcome = page.getByRole('button', { name: 'Dismiss welcome' });
    await expect(welcome).toBeVisible({ timeout: 60000 });
    await welcome.click();
    // The model catalog is lazy-loaded by chat Settings, not by project menus.
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    const navigation = page.getByRole('complementary', {
        name: 'Navigation',
    });
    // The workspace tablist owns its controls through aria-owns, not DOM nesting.
    const tabs = page.getByRole('tab');
    const projectsRail = navigation.locator('#btn-page-sidebar-projects-home');
    await expect(projectsRail).toHaveCount(0);
    const originalTabs = await tabs.allTextContents();
    await navigation
        .getByRole('button', { name: 'Projects', exact: true })
        .click();
    const projects = navigation.getByRole('region', {
        name: 'Projects',
        exact: true,
    });
    await expect(projects).toBeVisible();
    await expect(
        projects.getByRole('heading', { name: 'No projects yet' }),
    ).toBeVisible();
    await expect(
        page.getByRole('textbox', { name: 'Message input' }),
    ).toBeVisible();
    expect(await tabs.allTextContents()).toEqual(originalTabs);
    await projects
        .getByRole('button', { name: 'New project', exact: true })
        .click();
    const newProjectDialog = page.getByRole('dialog', {
        name: 'New Project',
        exact: true,
    });
    await expect(newProjectDialog).toBeVisible();
    await expect(
        newProjectDialog.getByRole('button', { name: 'Create', exact: true }),
    ).toBeDisabled();
    await newProjectDialog.getByPlaceholder('Project title').fill('Cancelled');
    await newProjectDialog
        .getByRole('button', { name: 'Cancel', exact: true })
        .click();
    await expect(newProjectDialog).not.toBeVisible();
    await expect(
        projects.getByRole('heading', { name: 'No projects yet' }),
    ).toBeVisible();
    await projects
        .getByRole('button', { name: 'Create a project', exact: true })
        .click();
    await expect(
        newProjectDialog.getByPlaceholder('Project title'),
    ).toHaveValue('');
    await newProjectDialog
        .getByPlaceholder('Project title')
        .fill('Sidebar project');
    await newProjectDialog
        .getByPlaceholder('Optional brief')
        .fill('Created with the shared project modal.');
    await page.screenshot({ path: info.outputPath('new-project-modal.png') });
    await newProjectDialog
        .getByRole('button', { name: 'Create', exact: true })
        .click();
    await expect(newProjectDialog).not.toBeVisible();
    await expect(
        projects.getByRole('heading', {
            name: 'Sidebar project',
            exact: true,
        }),
    ).toBeVisible();
    await expect(
        projects.getByText('Created with the shared project modal.', {
            exact: true,
        }),
    ).toBeVisible();
    await projects
        .getByRole('button', { name: 'Settings', exact: true })
        .click();
    await projects
        .getByLabel('Instructions', { exact: true })
        .fill('Sidebar instructions remain editable.');
    const defaultModel = projects.getByRole('button', {
        name: 'Default model',
        exact: true,
    });
    await defaultModel.click();
    await page
        .getByRole('option', { name: 'Sidebar test model', exact: true })
        .click();
    // Wait for the model menu's focus trap to leave before using the keyboard.
    await expect(
        page.getByRole('option', {
            name: 'Sidebar test model',
            exact: true,
            includeHidden: true,
        }),
    ).toHaveCount(0);
    const duplicatePermission = projects.getByRole('combobox', {
        name: 'Permission for Duplicate document',
        exact: true,
    });
    const documentTools = projects.getByRole('button', {
        name: 'Document tools',
        exact: true,
    });
    await expect(duplicatePermission).not.toBeVisible();
    await documentTools.press('Enter');
    await expect(duplicatePermission).toBeVisible();
    const toolSearch = projects.getByRole('textbox', {
        name: 'Search project tools',
        exact: true,
    });
    await toolSearch.fill('Find');
    await expect(
        projects.getByRole('combobox', {
            name: 'Permission for Find documents',
            exact: true,
        }),
    ).toBeVisible();
    await expect(duplicatePermission).not.toBeVisible();
    await toolSearch.fill('');
    await expect(duplicatePermission).not.toBeVisible();
    await documentTools.press('Enter');
    const sidebarBounds = (await projects.boundingBox())!;
    const toolsBounds = (await projects
        .getByRole('region', { name: 'Project tools', exact: true })
        .boundingBox())!;
    // The theme's interface scale applies as body zoom; the 20px inset is CSS px.
    const zoom = await page.evaluate(() => Number(getComputedStyle(document.body).zoom) || 1);
    expect(toolsBounds.x + toolsBounds.width).toBeLessThanOrEqual(
        sidebarBounds.x + sidebarBounds.width - 20 * zoom,
    );
    const duplicateHelp = page.getByText(
        'Make a separate copy of a document.',
        { exact: true },
    );
    await expect(duplicateHelp).not.toBeVisible();
    await duplicatePermission.click();
    await expect(duplicateHelp).toBeVisible();
    await page.getByRole('option', { name: 'Ask first', exact: true }).click();
    await expect(
        projects.getByLabel('Allowed repositories for Duplicate document', {
            exact: true,
        }),
    ).toHaveCount(0);
    await expect(
        projects.getByText('Search documents', { exact: true }),
    ).not.toBeVisible();
    await projects
        .getByRole('button', { name: 'Save changes', exact: true })
        .click();
    await expect(projects.getByRole('status')).toHaveText('All changes saved');
    await projects
        .getByLabel('Instructions', { exact: true })
        .fill('Discard this draft.');
    await projects
        .getByRole('button', { name: 'Discard changes', exact: true })
        .click();
    await expect(
        projects.getByLabel('Instructions', { exact: true }),
    ).toHaveValue('Sidebar instructions remain editable.');
    await expect(defaultModel).toContainText('Sidebar test model');
    await expect(duplicatePermission).toContainText('Ask first');
    await expect(
        projects.getByRole('button', {
            name: 'Save changes',
            exact: true,
        }),
    ).toBeDisabled();
    await documentTools.click();
    await projects
        .getByRole('heading', { name: 'Settings', exact: true })
        .scrollIntoViewIfNeeded();
    const settingsPath = info.outputPath('project-settings-redesigned.png');
    await page.screenshot({ path: settingsPath });
    await info.attach('project-settings-redesigned', {
        path: settingsPath,
        contentType: 'image/png',
    });
    await navigation.screenshot({
        path: info.outputPath('project-settings-sidebar-light.png'),
        animations: 'disabled',
    });
    const toolsHeading = projects.getByRole('heading', {
        name: 'Tools',
        exact: true,
    });
    await toolsHeading.evaluate((heading) =>
        heading.scrollIntoView({ block: 'start' }),
    );
    await navigation.screenshot({
        path: info.outputPath('project-settings-tools-collapsed-light.png'),
        animations: 'disabled',
    });
    await documentTools.click();
    await toolsHeading.evaluate((heading) =>
        heading.scrollIntoView({ block: 'start' }),
    );
    await navigation.screenshot({
        path: info.outputPath('project-settings-tools-light.png'),
        animations: 'disabled',
    });
    await projects
        .getByRole('button', { name: 'Overview', exact: true })
        .click();
    await projects
        .getByRole('button', { name: 'All projects', exact: true })
        .click();
    await projects
        .getByRole('button', { name: 'Pin project', exact: true })
        .click();
    const search = navigation.getByRole('textbox', {
        name: 'Filter sidebar by title',
    });
    await search.fill('Sidebar project');
    await expect(
        projects.getByRole('button', { name: /^Sidebar project(?: |$)/ }),
    ).toBeVisible();
    await search.fill('Nothing matches');
    await expect(
        projects.getByRole('heading', { name: 'No matching projects' }),
    ).toBeVisible();
    await search.clear();
    expect(await tabs.allTextContents()).toEqual(originalTabs);
    const bounds = await projects.boundingBox();
    expect(bounds!.width).toBeLessThan(600);
    await info.attach('sidebar-projects-receipt', {
        contentType: 'application/json',
        body: JSON.stringify({
            originalTabs,
            bounds,
            assertions: [
                'sidebar containment',
                'active chat retained',
                'no project pane/tab',
                'create/save/pin/search',
            ],
        }),
    });
    const screenshot = info.outputPath('projects-sidebar.png');
    await page.screenshot({ path: screenshot });
    await info.attach('projects-sidebar', {
        path: screenshot,
        contentType: 'image/png',
    });
    await projects.getByRole('button', { name: 'Home', exact: true }).click();
    await navigation.screenshot({
        path: info.outputPath('home-projects-navigation.png'),
        animations: 'disabled',
    });
    await navigation.getByText('Sidebar project', { exact: true }).click();
    await expect(
        projects.getByRole('heading', {
            name: 'Sidebar project',
            exact: true,
        }),
    ).toBeVisible();
    // Direct Home shortcuts return to Home; the full project list is a separate destination.
    await expect(
        projects.getByRole('button', { name: 'Home', exact: true }),
    ).toBeVisible();
    await projects.getByRole('button', { name: 'Home', exact: true }).click();
    const projectsLink = navigation
        .getByRole('button', { name: 'Projects', exact: true });
    await expect(projectsLink).toBeVisible();
    const projectLinkBounds = await projectsLink.boundingBox();
    const documentLinkBounds = await navigation
        .getByRole('button', { name: 'Documents', exact: true })
        .boundingBox();
    expect(projectLinkBounds!.y).toBeGreaterThan(documentLinkBounds!.y);
    await projectsLink.click();
    await expect(
        projects.getByRole('heading', { name: 'Projects', exact: true }),
    ).toBeVisible();
    await projects.getByRole('button', { name: /^Sidebar project(?: |$)/ }).click();
    await expect(
        projects.getByRole('button', {
            name: 'All projects',
            exact: true,
        }),
    ).toBeVisible();
    expect(await tabs.allTextContents()).toEqual(originalTabs);
    await expect(
        projects.getByRole('button', { name: 'Chats', exact: true }),
    ).toHaveCount(0);
    for (const name of ['Settings', /^Project actions for /]) {
        const control = await projects
            .getByRole('button', { name, exact: typeof name === 'string' })
            .first()
            .boundingBox();
        expect(control!.x).toBeGreaterThanOrEqual(bounds!.x);
        expect(control!.x + control!.width).toBeLessThanOrEqual(
            bounds!.x + bounds!.width,
        );
    }
    const detail = info.outputPath('project-home-sidebar-empty.png');
    await page.screenshot({ path: detail });
    await info.attach('project-home-sidebar', {
        path: detail,
        contentType: 'image/png',
    });
    // Sections are focused sidebar pages, with a clear path back to the project.
    await openProjectSection(page, 'Knowledge');
    await expect(
        projects.getByRole('heading', { name: 'Knowledge', exact: true }),
    ).toBeVisible();
    await expect(
        projects.getByRole('button', {
            name: 'All projects',
            exact: true,
        }),
    ).toHaveCount(0);
    await expect(
        projects.getByRole('button', { name: 'Overview', exact: true }),
    ).toHaveCount(1);
    await expect(
        page.getByRole('textbox', { name: 'Note title' }),
    ).toHaveCount(0);
    await projects
        .getByRole('button', { name: 'Add source', exact: true })
        .click();
    await page
        .getByRole('dialog', { name: 'Add source', exact: true })
        .getByRole('button', { name: 'Write a note', exact: true })
        .click();
    await page
        .getByRole('textbox', { name: 'Note title' })
        .fill('Project note');
    await page
        .getByRole('textbox', { name: 'Note text' })
        .fill('Project document activity marker.');
    await page
        .getByRole('button', { name: 'Add note', exact: true })
        .click();
    await openProjectSection(page, 'Memory');
    await expect(
        projects.getByRole('heading', { name: 'Memory', exact: true }),
    ).toBeVisible();
    await expect(
        page.getByRole('textbox', { name: 'New project memory' }),
    ).toHaveCount(0);
    await projects
        .getByRole('button', { name: 'Add memory', exact: true })
        .click();
    await page
        .getByRole('textbox', { name: 'New project memory' })
        .fill('A saved memory remains editable.');
    await page
        .getByRole('button', { name: 'Save memory', exact: true })
        .click();
    await expect(
        projects.getByText('A saved memory remains editable.', {
            exact: true,
        }),
    ).toBeVisible();
    await projects
        .getByRole('button', { name: 'Memory actions', exact: true })
        .click();
    await page
        .getByRole('menuitem', { name: 'Edit memory', exact: true })
        .click();
    await page
        .getByLabel('Edit saved memory')
        .fill('An edited memory persists.');
    await page
        .getByRole('button', { name: 'Save changes', exact: true })
        .click();
    await expect(
        projects.getByText('An edited memory persists.', { exact: true }),
    ).toBeVisible();
    for (const text of [
        'Keep the interface calm: clear labels and consistent spacing.',
        'Temporary chat attachments stay in their conversation unless explicitly added to project knowledge.',
        'Reuse the existing Files library for project knowledge.',
        'Test the complete flow before calling a change finished.',
        'Disposable memory to check keyboard actions.',
    ]) {
        await projects
            .getByRole('button', { name: 'Add memory', exact: true })
            .click();
        await page
            .getByRole('textbox', { name: 'New project memory' })
            .fill(text);
        await page
            .getByRole('button', { name: 'Save memory', exact: true })
            .click();
        await expect(projects.getByText(text, { exact: true })).toBeVisible();
    }
    const disposableMemory = projects.getByRole('article').filter({
        hasText: 'Disposable memory to check keyboard actions.',
    });
    await disposableMemory
        .getByRole('button', { name: 'Memory actions', exact: true })
        .press('Enter');
    await page
        .getByRole('menuitem', { name: 'Delete memory', exact: true })
        .press('Enter');
    await expect(disposableMemory).toHaveCount(0);
    await expect(projects.getByRole('article')).toHaveCount(5);
    await projects
        .getByRole('heading', { name: 'Memory', exact: true })
        .scrollIntoViewIfNeeded();
    await page.screenshot({
        path: info.outputPath('project-memory-sidebar.png'),
        animations: 'disabled',
    });
    await navigation.screenshot({
        path: info.outputPath('project-memory-sidebar-detail.png'),
        animations: 'disabled',
    });
    await openProjectSection(page, 'Knowledge');
    await page.screenshot({
        path: info.outputPath('project-knowledge-sidebar.png'),
        animations: 'disabled',
    });
    await navigation.screenshot({
        path: info.outputPath('project-knowledge-sidebar-detail.png'),
        animations: 'disabled',
    });
    await projects
        .getByRole('button', { name: 'Overview', exact: true })
        .click();
    await expect(
        projects.getByRole('button', {
            name: 'Edit project brief',
            exact: true,
        }),
    ).toBeVisible();
    expect(await tabs.allTextContents()).toEqual(originalTabs);
    const projectCreate = projects.getByRole('button', {
        name: 'New in Sidebar project',
        exact: true,
    });
    await projectCreate.click();
    await page.getByRole('menuitem', { name: 'New document', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Document title' })).toBeVisible();
    await expect(
        projects.getByRole('region', { name: 'Project Explorer' })
            .getByRole('button', { name: 'Untitled', exact: true }),
    ).toBeVisible();

    await projects.getByRole('button', { name: 'Recent', exact: true }).click();
    await projectCreate.press('Enter');
    await page.getByRole('menuitem', { name: 'New chat', exact: true }).press('Enter');
    const activity = projects.getByRole('region', {
        name: 'Project activity',
        exact: true,
    });
    await expect(
        activity.getByText('Project note', { exact: true }),
    ).toBeVisible();
    await expect(
        activity.getByRole('button', { name: 'Open New chat', exact: true }),
    ).toBeVisible();
    await expect(
        activity.getByRole('button', { name: 'Today', exact: true }),
    ).toBeVisible();
    await page.screenshot({
        path: info.outputPath('project-home-sidebar.png'),
        animations: 'disabled',
    });
    await activity.getByText('Project note', { exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Project note', exact: true }))
        .toHaveAttribute('aria-selected', 'true');
    await page
        .getByRole('button', { name: 'Switch to dark mode', exact: true })
        .click();
    await page.screenshot({
        path: info.outputPath('project-home-sidebar-dark.png'),
        animations: 'disabled',
    });
    await openProjectSection(page, 'Memory');
    await page.screenshot({
        path: info.outputPath('project-memory-sidebar-dark.png'),
        animations: 'disabled',
    });
    await openProjectSection(page, 'Knowledge');
    await page.screenshot({
        path: info.outputPath('project-knowledge-sidebar-dark.png'),
        animations: 'disabled',
    });
    await openProjectSection(page, 'Settings');
    await defaultModel.click();
    await page
        .getByRole('option', { name: 'Use chat default', exact: true })
        .click();
    await projects
        .getByRole('button', { name: 'Save changes', exact: true })
        .click();
    await expect(projects.getByRole('status')).toHaveText('All changes saved');
    await expect(defaultModel).toContainText('Use chat default');
    await projects
        .getByRole('heading', { name: 'Settings', exact: true })
        .scrollIntoViewIfNeeded();
    await navigation.screenshot({
        path: info.outputPath('project-settings-sidebar-dark.png'),
        animations: 'disabled',
    });
    // A large collection must keep Home and the full list's mounted work bounded.
    const startedAt = Date.now();
    if (!clientUrl) throw new Error('Workspace DB module did not load.');
    await page.evaluate(async url => {
        const { getDb } = await import(url);
        const db = getDb();
        await db.projects.bulkPut(Array.from({ length: 2000 }, (_, i) => ({
            id: `bulk-project-${i}`,
            name: `Bulk project ${i}`,
            description: null,
            data: Array.from({ length: 20 }, (_, j) => ({
                id: `missing-child-${i}-${j}`,
                kind: 'chat',
            })),
            created_at: 1,
            updated_at: 2000000000 + i,
            clock: 1,
            deleted: false,
        })));
    }, clientUrl);
    await openAllProjects(page);
    await createProject(page, 'Collection refresh');
    await navigation
        .getByRole('button', { name: 'Home', exact: true })
        .first()
        .click();
    const homeProjects = navigation.locator('[data-project-id]');
    await expect(homeProjects).toHaveCount(5);
    await expect(homeProjects.first().getByRole('button', { name: 'Open project Sidebar project', exact: true }))
        .toHaveAccessibleDescription('Pinned project');
    await expect(homeProjects.nth(1)).toHaveAttribute('data-project-id', 'bulk-project-1999');
    const homeDurationMs = Date.now() - startedAt;
    await navigation.screenshot({
        path: info.outputPath('home-five-projects.png'),
        animations: 'disabled',
    });
    await navigation
        .getByRole('button', { name: 'Show more', exact: true })
        .click();
    await expect(
        projects.getByRole('heading', { name: 'Projects', exact: true }),
    ).toBeVisible();
    await expect(
        projects.getByRole('button', {
            name: 'Bulk project 1999',
            exact: true,
        }),
    ).toBeVisible();
    const mountedProjectRows = await projects
        .getByRole('button', { name: /^Bulk project / })
        .count();
    expect(mountedProjectRows).toBeGreaterThan(0);
    expect(mountedProjectRows).toBeLessThan(80);
    await search.fill('Bulk project 0');
    await projects
        .getByRole('button', { name: 'Bulk project 0', exact: true })
        .click();
    await expect(
        projects.getByRole('heading', {
            name: 'Bulk project 0',
            exact: true,
        }),
    ).toBeVisible();
    await expect(
        projects.getByRole('button', {
            name: 'All projects',
            exact: true,
        }),
    ).toBeVisible();
    await search.clear();
    const receiptPath = info.outputPath('large-projects-receipt.json');
    await writeFile(
        receiptPath,
        JSON.stringify({
            projects: 2000,
            legacyReferences: 40000,
            homeRows: 5,
            mountedProjectRows,
            homeDurationMs,
        }),
    );
    await info.attach('large-projects-receipt', {
        contentType: 'application/json',
        path: receiptPath,
    });
});
// Observable failures: lost settings on reload; one project leaking another's memories;
// worker startup, malformed DOCX/PDF handling; failed replacement losing the current source.
function pdf(text: string) {
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
    let body = '%PDF-1.4\n';
    const offsets = [0];
    for (const [i, object] of objects.entries()) {
        offsets.push(Buffer.byteLength(body));
        body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    }
    const xref = Buffer.byteLength(body);
    body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((o) => String(o).padStart(10, '0') + ' 00000 n \n')
        .join(
            '',
        )}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(body);
}
test('persistent projects retain settings, extract files, preserve failed replacements, and isolate memory', async ({
    page,
}, info) => {
    test.setTimeout(180000);
    await page.goto('/__or3-projects-journey');
    await createProject(page, 'Saffron');
    await openProjectSection(page, 'Settings');
    await page
        .getByLabel('Instructions', { exact: true })
        .fill('Prefer concise source-backed answers.');
    await page
        .getByRole('button', { name: 'Save changes', exact: true })
        .click();
    await openProjectSection(page, 'Memory');
    await page.getByRole('button', { name: 'Add memory', exact: true }).click();
    await page
        .getByRole('textbox', { name: 'New project memory' })
        .fill('Use saffron deployment.');
    await expect(page.getByRole('combobox', { name: 'Memory kind' })).toHaveCount(0);
    await page
        .getByRole('button', { name: 'Save memory', exact: true })
        .click();
    await openProjectSection(page, 'Knowledge');
    const upload = page.getByLabel('Upload project knowledge');
    await upload.setInputFiles({
        name: 'saffron.pdf',
        mimeType: 'application/pdf',
        buffer: pdf('Saffron PDF acceptance marker'),
    });
    const source = page.locator('article').filter({ hasText: 'saffron.pdf' });
    await expect(source).toContainText('ready', { timeout: 45000 });
    await source.getByRole('button', { name: 'Preview saffron.pdf', exact: true }).click();
    await expect(
        page
            .getByRole('region', { name: 'Projects', exact: true })
            .locator('pre'),
    ).toContainText('Saffron PDF acceptance marker');
    await page.getByRole('button', { name: 'Back to Knowledge' }).click();
    const actions = source.getByRole('button', { name: 'Actions for saffron.pdf' });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Replace', exact: true }).click();
    await upload.setInputFiles({
        name: 'broken.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('not a PDF'),
    });
    await expect(source).toContainText('failed', { timeout: 45000 });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Revision history' }).click();
    const history = page.getByRole('dialog', { name: 'Revision history' });
    await expect(history).toContainText('Current · ready');
    const beforeRetry = (await projectState(page)).sources.find(
        (row) => JSON.parse(row.content).title === 'saffron.pdf',
    )!.clock;
    await history.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect
        .poll(
            async () =>
                (await projectState(page)).sources.find(
                    (row) => JSON.parse(row.content).title === 'saffron.pdf',
                )?.clock,
        )
        .toBeGreaterThan(beforeRetry);
    await expect(history).toContainText('Current · ready');
    await history.getByRole('button', { name: 'Close', exact: true }).click();

    const docx = zipSync({
        '[Content_Types].xml': strToU8(
            '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
        '_rels/.rels': strToU8(
            '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        ),
        'word/document.xml': strToU8(
            '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Saffron DOCX acceptance marker</w:t></w:r></w:p></w:body></w:document>',
        ),
    });
    await expect(upload).toBeEnabled();
    await upload.setInputFiles({
        name: 'saffron.docx',
        mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(docx),
    });
    await expect(
        page.locator('article').filter({ hasText: 'saffron.docx' }),
    ).toContainText('ready', { timeout: 45000 });
    await expect(upload).toBeEnabled();
    await upload.setInputFiles({
        name: 'scanned.pdf',
        mimeType: 'application/pdf',
        buffer: pdf(''),
    });
    await expect(
        page.locator('article').filter({ hasText: 'scanned.pdf' }),
    ).toContainText('OCR', { timeout: 45000 });
    await expect(upload).toBeEnabled();
    await upload.setInputFiles({
        name: 'oversized.txt',
        mimeType: 'text/plain',
        buffer: Buffer.alloc(20 * 1024 * 1024 + 1, 'a'),
    });
    await expect(page.getByRole('alert')).toContainText('Choose a smaller file and try again.');
    await expect(
        page.locator('article').filter({ hasText: 'oversized.txt' }),
    ).toHaveCount(0);
    await openNoteComposer(page);
    await page
        .getByRole('textbox', { name: 'Note title', exact: true })
        .fill('Saffron working note');
    await page
        .getByRole('textbox', { name: 'Note text', exact: true })
        .fill('Keep a compact project brief.');
    await page.getByRole('button', { name: 'Add note', exact: true }).click();
    await expect(
        page.locator('article').filter({ hasText: 'Saffron working note' }),
    ).toContainText('ready');
    await page.reload();
    await page
        .getByRole('button', { name: 'Saffron', exact: false })
        .first()
        .click();
    await openProjectSection(page, 'Memory');
    await expect(
        page.getByText('Use saffron deployment.', { exact: true }),
    ).toBeVisible();
    await openProjectSection(page, 'Settings');
    await expect(page.getByLabel('Instructions', { exact: true })).toHaveValue(
        'Prefer concise source-backed answers.',
    );
    await openAllProjects(page);
    await createProject(page, 'Basil');
    await openProjectSection(page, 'Memory');
    await expect(page.getByLabel('Edit saved memory')).toHaveCount(0);
    const path = info.outputPath('project-isolation.png');
    await page.screenshot({ path });
    await info.attach('project-isolation', {
        path,
        contentType: 'image/png',
    });
    // Desktop persistence proof does not cover narrow layouts or keyboard inputs.
    await page.setViewportSize({ width: 390, height: 844 });
    await openProjectSection(page, 'Settings');
    await page.getByLabel('Instructions', { exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(
        page.getByLabel('Default model', { exact: true }),
    ).toBeFocused();
    expect(
        await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
    ).toBe(true);
    const mobilePath = info.outputPath('project-mobile.png');
    await page.screenshot({ path: mobilePath });
    await info.attach('project-mobile', {
        path: mobilePath,
        contentType: 'image/png',
    });
});

// This owns the exported browser artifact and destructive restore boundary:
// lost internal posts, missing revision bytes, and a deleted memory resurrected
// incorrectly can pass local store tests while breaking a user's portable backup.
test('project backup restores memories and extracted revision bytes', { tag: '@workspace-recovery' }, async ({
    page,
}, info) => {
    test.setTimeout(180000);
    // Exercise the real download fallback used by browsers without native save pickers.
    await page.addInitScript(() => {
        Object.defineProperty(window, 'showSaveFilePicker', {
            value: undefined,
            configurable: true,
        });
    });
    await page.goto('/__or3-projects-journey');
    await createProject(page, 'Backup project');
    await openProjectSection(page, 'Memory');
    await page.getByRole('button', { name: 'Add memory', exact: true }).click();
    await page
        .getByRole('textbox', { name: 'New project memory' })
        .fill('Backup retained decision');
    await page
        .getByRole('button', { name: 'Save memory', exact: true })
        .click();
    await openProjectSection(page, 'Knowledge');
    await page.getByLabel('Upload project knowledge').setInputFiles({
        name: 'retained.pdf',
        mimeType: 'application/pdf',
        buffer: pdf('Backup extraction marker'),
    });
    await expect(
        page.locator('article').filter({ hasText: 'retained.pdf' }),
    ).toContainText('ready', { timeout: 45000 });
    await page
        .getByRole('button', { name: 'Backup and restore', exact: true })
        .click();
    const downloaded = page.waitForEvent('download');
    await page
        .getByRole('button', { name: 'Export', exact: true })
        .click();
    const backup = await downloaded;
    const path = info.outputPath('project-backup.or3.jsonl');
    await backup.saveAs(path);
    await info.attach('project-backup', {
        path,
        contentType: 'application/jsonl',
    });
    const exported = await readFile(path, 'utf8');
    expect(exported).toContain('Backup retained decision');
    expect(exported).toContain('or3:project-source');
    await page
        .getByRole('button', { name: 'Project workspace', exact: true })
        .click();
    await openAllProjects(page);
    await page
        .getByRole('button', { name: 'Backup project', exact: false })
        .first()
        .click();
    await openProjectSection(page, 'Memory');
    await page
        .getByRole('button', { name: 'Memory actions', exact: true })
        .click();
    await page
        .getByRole('menuitem', { name: 'Delete memory', exact: true })
        .click();
    await expect(page.getByLabel('Edit saved memory')).toHaveCount(0);
    await page
        .getByRole('button', { name: 'Backup and restore', exact: true })
        .click();
    await page.locator('input[type=file]').setInputFiles(path);
    await page.getByRole('button', { name: /Replace workspace/ }).click();
    await page
        .getByRole('button', { name: 'Import', exact: true })
        .click();
    await expect(page.getByText(/Last import/).first()).toBeVisible({
        timeout: 60000,
    });
    await page
        .getByRole('button', { name: 'Project workspace', exact: true })
        .click();
    await openAllProjects(page);
    await page
        .getByRole('button', { name: 'Backup project', exact: false })
        .first()
        .click();
    await openProjectSection(page, 'Memory');
    await expect(
        page.getByText('Backup retained decision', { exact: true }),
    ).toBeVisible();
    await openProjectSection(page, 'Knowledge');
    await page
        .locator('article')
        .filter({ hasText: 'retained.pdf' })
        .getByRole('button', { name: 'Preview retained.pdf', exact: true })
        .click();
    await expect(
        page
            .getByRole('region', { name: 'Projects', exact: true })
            .locator('pre'),
    ).toContainText('Backup extraction marker');
});

// Failure inventory: while a confirmed import waits on storage, its mode,
// conflict switch or file can still be changed, so the screen shows a policy
// other than the one running (append silently becoming a destructive replace).
test('a pending backup import freezes its mode, conflict policy, and file', async ({
    page,
}, info) => {
    test.setTimeout(120000);
    await page.addInitScript(() => {
        Object.defineProperty(window, 'showSaveFilePicker', {
            value: undefined,
            configurable: true,
        });
    });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto('/__or3-projects-journey');
    await createProject(page, 'Frozen import project');
    await page
        .getByRole('button', { name: 'Backup and restore', exact: true })
        .click();
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const path = info.outputPath('frozen-import.or3.jsonl');
    await (await downloaded).saveAs(path);
    await page.locator('input[type=file]').setInputFiles(path);
    const append = page.getByRole('button', { name: /Append & merge/ });
    const replace = page.getByRole('button', { name: /Replace workspace/ });
    const overwrite = page.getByRole('switch', {
        name: 'Overwrite conflicting records',
    });
    await append.click();
    await overwrite.click();
    await expect(overwrite).toBeChecked();
    // Another connection holds every store, as a busy tab would, so the
    // confirmed import stays pending after its asynchronous preparation.
    const clientUrl = requests.find((url) => /\/db\/client\.ts(?:\?|$)/.test(url));
    expect(clientUrl).toBeTruthy();
    await page.evaluate(async (url) => {
        const name = (await import(url)).getDb().name as string;
        await new Promise<void>((resolve, reject) => {
            const open = indexedDB.open(name);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const stores = Array.from(db.objectStoreNames);
                const tx = db.transaction(stores, 'readwrite');
                const store = tx.objectStore(stores[0]!);
                let held = true;
                const spin = () => {
                    if (held) store.count().onsuccess = spin;
                };
                spin();
                (window as unknown as { __releaseImportHold: () => Promise<void> })
                    .__releaseImportHold = () => new Promise<void>((done) => {
                        tx.oncomplete = () => { db.close(); done(); };
                        held = false;
                    });
                resolve();
            };
        });
    }, clientUrl!);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(page.getByText(/Applying backup/)).toBeVisible();
    const frozen: string[] = [];
    for (const [name, control] of [
        ['append', append],
        ['replace', replace],
        ['overwrite', overwrite],
        ['change file', page.getByRole('button', { name: 'Change', exact: true })],
        ['clear file', page.getByRole('button', { name: 'Clear selected file', exact: true })],
    ] as const) {
        await expect(control).toBeDisabled();
        frozen.push(name);
    }
    // A change event that bypasses the disabled button cannot retarget the file.
    await page.locator('input[type=file]').evaluate((input: HTMLInputElement) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(['{}'], 'other-backup.json'));
        input.files = transfer.files;
        input.dispatchEvent(new Event('change'));
    });
    await expect(append).toHaveAttribute('aria-pressed', 'true');
    await expect(overwrite).toBeChecked();
    await expect(page.getByText('frozen-import.or3.jsonl', { exact: true })).toBeVisible();
    await page.evaluate(() =>
        (window as unknown as { __releaseImportHold: () => Promise<void> }).__releaseImportHold(),
    );
    await expect(page.getByText(/Last import/).first()).toBeVisible({
        timeout: 60000,
    });
    await expect(page.getByText('other-backup.json')).toHaveCount(0);
    await expect(append).toHaveAttribute('aria-pressed', 'true');
    await expect(overwrite).toBeChecked();
    const receiptPath = info.outputPath('frozen-import-receipt.json');
    await writeFile(receiptPath, JSON.stringify({
        frozenWhilePending: frozen,
        modeAfterImport: (await append.getAttribute('aria-pressed')) === 'true' ? 'append' : 'replace',
        overwriteAfterImport: await overwrite.isChecked(),
        selectedFile: await page.locator('#dashboard-workspace-import-section .dashboard-list-label').innerText(),
        importStatus: await page.getByText(/Last import/).first().innerText(),
    }, null, 2));
    await info.attach('frozen-import-receipt', { path: receiptPath, contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath('frozen-import.png'), fullPage: true });
});

test('project A keeps its captured context while project B opens during streaming', async ({
    page,
}, info) => {
    test.setTimeout(120000);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto('/__or3-chat-journey-test?project=1');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await input.fill('journey:project-pane saffron');
    await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
    await expect
        .poll(async () => (await projectState(page)).requests.length)
        .toBe(1);
    await expect(
        page.getByRole('button', { name: 'Stop generation' }),
    ).toBeVisible();
    await openAllProjects(page);
    await page
        .getByRole('button', { name: 'Basil isolation project', exact: true })
        .click();
    await expect(
        page.getByRole('heading', {
            name: 'Basil isolation project',
            exact: true,
        }),
    ).toBeVisible();
    await expect
        .poll(
            async () =>
                (await projectState(page)).messages.find(
                    (row) => row.role === 'assistant',
                )?.data.content,
            { timeout: 15000 },
        )
        .toBe('Hello from deterministic stream.');
    const state = await projectState(page);
    expect(state.requests).toHaveLength(1);
    expect(JSON.stringify(state.requests[0])).toContain(
        'Saffron saved decision marker',
    );
    expect(JSON.stringify(state.requests[0])).not.toContain(
        'Basil secret isolation marker',
    );
    const path = info.outputPath('project-pane-capture.json');
    await writeFile(path, JSON.stringify(state, null, 2));
    await info.attach('project-pane-capture', {
        path,
        contentType: 'application/json',
    });
});

// The real native send path owns this contract: request capture must contain the
// owning project's state and actual vision input, with persisted request evidence.
// The standalone Home journey cannot detect inference or foreground pane races.
test('project chat keeps captured context and memory actions without an inline inspector', async ({
    page,
}, info) => {
    test.setTimeout(120000);
    await page.addInitScript(() => localStorage.setItem('openrouter_model_catalog_v1', JSON.stringify({ data: [{ id: 'context-fixture-large', name: 'context-fixture-large', context_length: 1000000, supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } }], fetchedAt: Date.now() })));
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto('/__or3-chat-journey-test?project=1&context=1');
    page.on('console', (message) => {
        if (message.type() === 'error')
            console.log(
                '[project browser error]',
                message.text().slice(0, 2000),
            );
    });
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await input.fill(
        'journey:context-reject Saffron project acceptance request',
    );
    await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
    await expect
        .poll(
            async () =>
                (await projectState(page)).messages.find(
                    (row) => row.role === 'assistant',
                )?.error,
        )
        .toBe('context_full');
    const failed = await projectState(page);
    expect(failed.checkpoints).toHaveLength(1);
    await expect(
        page.getByRole('button', { name: 'Retry message', exact: true }).last(),
    ).toBeVisible({ timeout: 30000 });
    await page.reload();
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /^Model catalog/ }).click();
    await page.getByRole('dialog', { name: 'Model catalog', exact: true }).locator('[data-model-id="context-fixture-large"]').getByRole('button', { name: 'Use model', exact: true }).click();
    await page
        .getByRole('button', { name: 'Retry message', exact: true })
        .last()
        .click();
    await expect(
        page.getByText('Hello from deterministic stream.', {
            exact: true,
        }),
    ).toBeVisible({ timeout: 30000 });
    const requests = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]'),
    );
    const recovered = await projectState(page);
    expect(recovered.checkpoints).toHaveLength(0);
    expect(
        recovered.messages
            .filter((row) => row.role === 'user')
            .map((row) => row.id),
    ).toEqual(
        failed.messages
            .filter((row) => row.role === 'user')
            .map((row) => row.id),
    );
    expect(
        recovered.messages
            .filter((row) => row.role === 'assistant')
            .map((row) => row.id),
    ).toEqual(
        failed.messages
            .filter((row) => row.role === 'assistant')
            .map((row) => row.id),
    );
    expect(requests).toHaveLength(2);
    expect(recovered.sources).toHaveLength(2);
    expect(requests[1].messages).toEqual(requests[0].messages);
    const body = JSON.stringify(requests[0]);
    expect(body).toContain('Saffron instruction marker');
    expect(body).toContain('Saffron brief marker');
    expect(body).toContain('Saffron saved decision marker');
    expect(body).toContain('preserve the original source');
    expect(body).toContain('data:image/png;base64,');
    expect(body).not.toContain('Basil secret isolation marker');
    // Project chats use the chat-settings tool toggles, like any other chat.
    expect(
        requests[0].tools.map((tool: any) => tool.function.name),
    ).toContain('get_open_pane_context');
    const indicator = page.getByRole('button', { name: /^Context ·/ });
    await expect(indicator).toHaveCount(0);
    await expect(page.getByText(/· Context used$/)).toHaveCount(0);
    const receipt = recovered.messages.find((row) => row.role === 'assistant')
        .data.project_context;
    expect(receipt).toMatchObject({
        project_id: 'workspace-journey-project',
        instructions: 'Saffron instruction marker: preserve evidence.',
    });
    expect(
        receipt.sources.filter((source: any) => source.state === 'included'),
    ).toHaveLength(2);
    expect(receipt.memories).toContainEqual(
        expect.objectContaining({
            kind: 'decision',
            text: 'Saffron saved decision marker: use SQLite.',
        }),
    );
    await page.reload();
    await expect(
        page.getByText('Hello from deterministic stream.', {
            exact: true,
        }),
    ).toBeVisible({ timeout: 60000 });
    await expect(indicator).toHaveCount(0);
    expect(
        (await projectState(page)).messages.find(
            (row) => row.role === 'assistant',
        ).data.project_context,
    ).toEqual(receipt);
    await info.attach('submitted-project-request', {
        body: JSON.stringify(requests, null, 2),
        contentType: 'application/json',
    });
    // Saving a response is an explicit, reviewed operation with real message provenance.
    await openAllProjects(page);
    await page
        .getByRole('button', { name: 'Basil isolation project', exact: true })
        .click();
    const rememberAction = page
        .getByRole('group', { name: 'Message actions', exact: true })
        .getByRole('button', {
            name: 'Remember for this project',
            exact: true,
        })
        .last();
    await expect(rememberAction).toBeVisible();
    await expect(rememberAction).toHaveText('');
    await rememberAction.click();
    const memoryDialog = page.getByRole('dialog', {
        name: 'Save project memory',
        exact: true,
    });
    // Name the owning project even while another project is visible in the sidebar.
    await expect(memoryDialog).toContainText('Save to Workspace fixture project');
    await expect(page.getByLabel('Review memory', { exact: true })).toHaveValue(
        'Hello from deterministic stream.',
    );
    await page.getByLabel('Review memory', { exact: true }).fill('   ');
    await expect(memoryDialog.getByRole('button', { name: 'Save memory', exact: true })).toBeDisabled();
    await page.getByLabel('Review memory', { exact: true }).fill('Hello from deterministic stream.');
    await expect(memoryDialog.getByRole('combobox')).toHaveCount(0);
    const reviewPath = info.outputPath('project-memory-review.png');
    await page.screenshot({ path: reviewPath });
    await info.attach('project-memory-review', { path: reviewPath, contentType: 'image/png' });
    await page
        .getByRole('button', { name: 'Save memory', exact: true })
        .click();
    await expect(
        page.getByRole('status').filter({ hasText: 'Saved to project.' }),
    ).toBeVisible();
    const savedMemory = (await projectState(page)).memories.find(
        (row) =>
            JSON.parse(row.content).text === 'Hello from deterministic stream.',
    );
    expect(savedMemory.title).toBe('workspace-journey-project');
    expect(JSON.parse(savedMemory.content)).toMatchObject({
        kind: 'fact',
        source_thread_id: 'saffron-project-chat',
        source_message_id: recovered.messages.find(
            (row) => row.role === 'assistant',
        ).id,
    });
    const path = info.outputPath('project-context-response.png');
    await page.screenshot({ path });
    await info.attach('project-context-response', {
        path,
        contentType: 'image/png',
    });
    // Ownership changes update actions without reloading or following sidebar state.
    await openAllProjects(page);
    await page
        .getByRole('button', { name: /^Workspace fixture project(?:\s|$)/ })
        .click();
    await openProjectSection(page, 'Settings');
    await page
        .getByRole('button', { name: 'Manage chats', exact: true })
        .click();
    await page
        .getByRole('group', { name: 'Saffron project chat', exact: true })
        .getByRole('button', { name: 'Remove', exact: true })
        .click();
    await expect(
        page.getByRole('button', {
            name: 'Remember for this project',
            exact: true,
        }),
    ).toHaveCount(0);
    await page
        .getByLabel('Move existing chat', { exact: true })
        .selectOption('saffron-project-chat');
    await page
        .getByRole('button', { name: 'Move into project', exact: true })
        .click();
    await expect(rememberAction).toBeVisible();
    await openAllProjects(page);
    await page
        .getByRole('button', { name: 'Basil isolation project', exact: true })
        .click();
    await expect(rememberAction).toBeVisible();
    await rememberAction.click();
    await expect(page.getByLabel('Review memory', { exact: true })).toHaveValue(
        'Hello from deterministic stream.',
    );
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(
        page.getByRole('dialog', { name: 'Save project memory' }),
    ).not.toBeVisible();
    await expect(indicator).toHaveCount(0);
    await rememberAction.scrollIntoViewIfNeeded();
    const actionPath = info.outputPath('project-memory-message-action.png');
    await page.screenshot({ path: actionPath });
    await info.attach('project-memory-message-action', {
        path: actionPath,
        contentType: 'image/png',
    });
});

// Handoffs must retain ownership and captured project context, and their
// original chats must remain excludable from project memory.
test('project handoff keeps captured project context and supports evidence exclusion', async ({
    page,
}, info) => {
    test.setTimeout(120000);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto('/__or3-chat-journey-test?project=1&compaction=1');
    await expect(page.getByTestId('fixture-compact')).toBeVisible({
        timeout: 60000,
    });
    await page.getByTestId('fixture-compact').click();
    await expect(page.locator('[data-compaction-card]')).toBeVisible({
        timeout: 30000,
    });
    const requests = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]'),
    );
    expect(requests).toHaveLength(1);
    const body = JSON.stringify(requests[0]);
    expect(body).toContain('Saffron instruction marker');
    expect(body).toContain('Saffron saved decision marker');
    expect(body).not.toContain('Basil secret isolation marker');
    expect(body).not.toContain('data:image/png');
    await openAllProjects(page);
    await page
        .getByRole('button', { name: /^Workspace fixture project(?:\s|$)/ })
        .click();
    await openProjectSection(page, 'Memory');
    await expect(
        page.getByRole('textbox', { name: 'Project brief', exact: true }),
    ).toHaveCount(0);
    await openProjectSection(page, 'Settings');
    await page
        .getByRole('button', { name: 'Manage chats', exact: true })
        .click();
    const row = page.getByRole('group', {
        name: 'Compaction original evidence',
        exact: true,
    });
    const includeInMemory = row.getByRole('switch', {
        name: 'Include Compaction original evidence in memory',
        exact: true,
    });
    await includeInMemory.click();
    await expect(includeInMemory).not.toBeChecked();
    await openProjectSection(page, 'Memory');
    await info.attach('project-handoff-request', {
        body: JSON.stringify(requests, null, 2),
        contentType: 'application/json',
    });
});

// Full sidebar event forwarding and real menu/dialog controls are the owning
// boundary for managing projects beyond Home's five shortcuts.
test('project review fixes keep drafts and expose management for every project', async ({ page }, info) => {
    await page.goto('/chat');
    await page.getByRole('button', { name: 'Dismiss welcome' }).click();
    const navigation = page.getByRole('complementary', { name: 'Navigation' });
    await navigation.getByRole('button', { name: 'Projects', exact: true }).click();
    const projects = page.getByRole('region', { name: 'Projects', exact: true });
    for (let index = 0; index < 7; index++) {
        if (index) await openAllProjects(page);
        await createProject(page, `Review project ${index}`);
    }
    await openAllProjects(page);
    const first = projects.getByRole('listitem').filter({ hasText: 'Review project 0' });
    const actions = first.getByRole('button', { name: 'Project actions for Review project 0' });
    await actions.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Rename project', exact: true })).toBeVisible();
    await expect(actions).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Rename project', exact: true })).toBeHidden();
    await expect(actions).toBeFocused();
    await page.keyboard.press('Space');
    await page.getByRole('button', { name: 'Rename project', exact: true }).click();
    const rename = page.getByRole('dialog', { name: 'Rename project', exact: true });
    await rename.getByPlaceholder('Project name').fill('Reviewed project');
    await rename.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(rename).not.toBeVisible();
    await projects.getByRole('button', { name: 'Reviewed project', exact: true }).click();
    await projects.getByRole('button', { name: 'Add project brief' }).click();
    await projects.getByRole('textbox', { name: 'Project brief', exact: true }).fill('Unsaved project plan');
    await openAllProjects(page);
    await projects.getByRole('button', { name: 'Review project 1', exact: true }).click();
    await openAllProjects(page);
    await projects.getByRole('button', { name: 'Reviewed project', exact: true }).click();
    await expect(projects.getByRole('textbox', { name: 'Project brief', exact: true })).toHaveValue('Unsaved project plan');
    await projects.getByRole('button', { name: 'Save brief' }).click();
    await expect(projects.getByLabel('Project brief', { exact: true })).toHaveText('Unsaved project plan');
    await projects.getByRole('button', { name: 'Project actions for Reviewed project' }).click();
    await page.getByRole('button', { name: 'Delete project', exact: true }).click();
    const deletion = page.getByRole('dialog', { name: 'Delete project', exact: true });
    await expect(deletion).toContainText('cannot be restored from Trash');
    await expect(deletion).toContainText('chats are detached');
    await expect(deletion).toContainText('documents and files remain');
    await deletion.getByRole('button', { name: /delete/i }).click();
    await expect(deletion).not.toBeVisible();
    await openAllProjects(page);
    await expect(projects.getByRole('button', { name: 'Reviewed project', exact: true })).toHaveCount(0);
    const screenshot = info.outputPath('projects-review-fixed.png');
    await page.screenshot({ path: screenshot });
    await info.attach('projects-review-fixed', { path: screenshot, contentType: 'image/png' });
    await info.attach('projects-review-receipt', { body: JSON.stringify({ renamedBeyondHomeLimit: true, preservedDraft: true, savedBrief: true, deletedFromHeader: true }), contentType: 'application/json' });
});

test('documents created from project chat messages join the project', async ({ page }, info) => {
    test.setTimeout(120000);
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto('/__or3-chat-journey-test?project=1&context=1');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await input.fill('Create a project document');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const reply = page.locator('.chat-message-container').filter({ hasText: 'Hello from deterministic stream.' }).last();
    await expect(reply).toBeVisible({ timeout: 30000 });
    await reply.hover();
    await reply.getByRole('button', { name: 'Create document', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Hello from deterministic stream.', { timeout: 30000 });
    const membership = async () => page.evaluate(async () => {
        for (const entry of await indexedDB.databases()) {
            if (!entry.name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(entry.name!);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            if (!db.objectStoreNames.contains('current_projects') || !db.objectStoreNames.contains('current_posts')) { db.close(); continue; }
            const read = (table: string) => new Promise<any[]>((resolve, reject) => {
                const request = db.transaction(table).objectStore(table).getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const project = (await read('current_projects')).find(row => row.id === 'workspace-journey-project');
            const posts = await read('current_posts');
            const docs = posts.filter(row => row.postType === 'doc' && !row.deleted);
            const sources = posts.filter(row => row.postType === 'or3:project-source' && row.title === 'workspace-journey-project' && !row.deleted).map(row => JSON.parse(row.content));
            db.close();
            if (project) return { project, docs, sources };
        }
        return null;
    });
    await expect.poll(async () => {
        const state = await membership();
        return state?.project.data?.filter((entry: any) => entry.kind === 'doc' && state.docs.some(doc => doc.id === entry.id && String(doc.content).includes('Hello from deterministic stream.'))).length;
    }).toBe(1);
    await expect.poll(async () => {
        const state = await membership();
        const doc = state?.docs.find(doc => String(doc.content).includes('Hello from deterministic stream.'));
        return state?.sources.filter(source => source.item_id === doc?.id && source.mode === 'relevant').length;
    }).toBe(1);
    await reply.hover();
    await reply.getByRole('button', { name: 'Create document', exact: true }).click();
    await expect.poll(async () => {
        const state = await membership();
        const doc = state?.docs.find(doc => String(doc.content).includes('Hello from deterministic stream.'));
        return state?.sources.filter(source => source.item_id === doc?.id).length;
    }).toBe(1);
    const path = info.outputPath('project-message-document.json');
    await writeFile(path, JSON.stringify(await membership(), null, 2));
    await info.attach('project-message-document', { path, contentType: 'application/json' });
});

test('project context survives reload on a document and respects returning to the list', async ({ page }) => {
    await page.goto('/chat');
    await page.getByRole('button', { name: 'Dismiss welcome' }).click({ timeout: 45000 });
    await page.getByRole('complementary', { name: 'Navigation' })
        .getByRole('button', { name: 'Projects', exact: true }).click();
    await createProject(page, 'Reload project');
    const projects = page.getByRole('region', { name: 'Projects', exact: true });
    await projects.getByRole('button', { name: 'New in Reload project' }).click();
    await page.getByRole('menuitem', { name: 'New document', exact: true }).click();
    await expect(page).toHaveURL(/\/docs\/.+/);
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Document title' })).toBeVisible();
    await expect(projects.getByRole('heading', { name: 'Reload project' })).toBeVisible();
    await openAllProjects(page);
    await page.reload();
    await expect(projects.getByRole('button', { name: 'New project', exact: true })).toBeVisible();
});

test('a settings link opens after the saved document tab restores', { tag: '@workspace-recovery' }, async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/chat');
    await page.getByRole('button', { name: 'Dismiss welcome' }).click({ timeout: 45000 });
    await page.keyboard.press('Control+Shift+D');
    const body = page.getByRole('textbox', { name: 'Document body' });
    await body.fill('Saved document');
    await expect(page).toHaveURL(/\/docs\/.+/);
    await page.reload();
    await expect(body).toContainText('Saved document', { timeout: 30000 });

    // Restoring that tab rewrites /chat to /docs/<id>. Keep the dashboard
    // loading until then, because the rewrite used to drop the link.
    let release = () => {};
    const restored = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/core\/dashboard\/core-items\.ts/, async route => { await restored; await route.continue(); });
    await page.goto('/chat?dashboard=core:settings&page=ai-settings');
    await expect(page).toHaveURL(/\/docs\/.+dashboard=core:settings/, { timeout: 30000 });
    release();
    await expect(page.locator('#dashboard-ai-fast-row')).toBeVisible({ timeout: 30000 });
});
