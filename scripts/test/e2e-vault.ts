import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareSourceSecrets } from '../../shared/dev/secrets';

export async function linkVaultProject(dir: string) {
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    await writeFile(join(dir, 'package.json'), '{}');
}

// Connector recovery reopens the same project after an intentional outage.
export async function openFixtureVault(dir: string) {
    const owner = await prepareSourceSecrets(dir, {
        PATH: process.env.PATH, HOME: process.env.HOME, SSR_AUTH_ENABLED: 'true', NODE_ENV: 'development',
    }, { mode: 'auto' });
    const env = Object.fromEntries(Object.entries(owner.env).filter(([key]) => key.startsWith('NUXT_SECRETS_')));
    return { env, close: owner.close };
}

export type FixtureVault = Awaited<ReturnType<typeof openFixtureVault>>;
