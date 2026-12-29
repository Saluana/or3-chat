import type { FileChooser, Locator } from '@playwright/test';

// The button captures the workspace and folder before the native picker opens.
export async function uploadWorkspaceFiles(files: Locator, input: Parameters<FileChooser['setFiles']>[0]) {
    const [picker] = await Promise.all([
        files.page().waitForEvent('filechooser'),
        files.getByRole('button', { name: /^Upload(?: to .+)?$/ }).click(),
    ]);
    await picker.setFiles(input);
}
