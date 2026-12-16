// @vitest-environment node
import { resolve } from 'node:path';
import { createNitro } from 'nitropack';
import { expect, it } from 'vitest';

it('keeps S3-only startup and erasure out of the shared Nitro auto-imports', async () => {
    const rootDir = process.cwd();
    const nitro = await createNitro({
        rootDir,
        srcDir: resolve(rootDir, 'server'),
        compatibilityDate: '2025-07-15',
        logLevel: 0,
    });
    try {
        // The filesystem profile has this shared barrel but omits the S3 module
        // and both S3 dependencies. Rollup still has to resolve barrel imports.
        const imports = (await nitro.unimport?.getImports() ?? []).map(entry => entry.name);
        expect(imports).toContain('accountDeletionEnabled');
        for (const name of [
            'prepareVersionedStorage', 'installVersionedStorage', 'installAccountDeletion',
            'runDeletionTurn', 'eraseLegacyWorkspaceBatch', 'eraseAccountTemplateBatch',
        ]) expect(imports).not.toContain(name);
    } finally {
        await nitro.close();
    }
});
