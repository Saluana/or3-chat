import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runForegroundCommand } from '../cloud/wizard/package-manager';
import { buildInboxSqlite } from './inbox-sqlite';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Local modules must be built by the launcher before selection. */
export function resolveDevProviderModule(
    moduleId: string,
    env: NodeJS.ProcessEnv = process.env,
): string {
    // An explicitly requested qualification build can replace only SQLite.
    if (moduleId === 'or3-provider-sqlite/nuxt' && env.OR3_INBOX_SQLITE_BUILD &&
        env.OR3_PROJECT_SQLITE_SOURCE && env.OR3_LOCAL_PROVIDERS !== 'false') {
        const entry = env.OR3_INBOX_SQLITE_BUILD;
        if (entry !== resolve(env.OR3_PROJECT_SQLITE_SOURCE, 'dist/module.mjs')) {
            throw new Error('Prepared SQLite module does not match OR3_PROJECT_SQLITE_SOURCE.');
        }
        if (!existsSync(entry)) throw new Error(`Prepared SQLite module disappeared: ${entry}`);
        return entry;
    }
    const requiredForPluginDevelopment = Boolean(
        env.OR3_PLUGIN_WATCH_ROOT && moduleId === 'or3-provider-basic-auth/nuxt'
    );
    if ((env.NODE_ENV !== 'development' && !requiredForPluginDevelopment) ||
        env.OR3_LOCAL_PROVIDERS === 'false') return moduleId;
    try {
        const parsedModules: unknown = JSON.parse(env.OR3_DEV_PROVIDER_MODULES ?? '{}');
        const modules = isRecord(parsedModules) ? parsedModules : {};
        const entry = modules[moduleId];
        if (typeof entry === 'string' && existsSync(entry)) return entry;
        if (entry && moduleId === 'or3-provider-sqlite/nuxt' && env.OR3_PROJECT_SQLITE_SOURCE) {
            throw new Error('Prepared SQLite module disappeared. Restart development to rebuild it.');
        }
        if (requiredForPluginDevelopment) {
            throw new Error('Watched plugin development requires the prepared local Basic Auth provider.');
        }
        if (entry) console.warn(`[or3-local] ${moduleId}: local build disappeared; using installed package.`);
    } catch (error) {
        if (requiredForPluginDevelopment || (env.OR3_PROJECT_SQLITE_SOURCE && moduleId === 'or3-provider-sqlite/nuxt')) throw error;
        console.warn('[or3-local] Invalid dev provider map; using installed packages.');
    }
    return moduleId;
}

/** Rebuild before selection: a stale or partially failed dist is never selected. */
export async function prepareLocalProviders(
    projectRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    build: (cwd: string, name: string) => Promise<void> = (cwd, name) =>
        runForegroundCommand({ command: 'bun', args: ['run', 'build'] }, { cwd, label: name, env }),
): Promise<Record<string, string>> {
    const modules: Record<string, string> = {};
    if (env.OR3_LOCAL_PROVIDERS === 'false' || (env.CI && env.OR3_LOCAL_PROVIDERS !== 'true')) {
        console.log('[or3-local] Using installed providers (local builds disabled).');
        return modules;
    }
    const manifest: unknown = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8'));
    const dependencies = {
        ...(isRecord(manifest) && isRecord(manifest.dependencies) ? manifest.dependencies : {}),
        ...(isRecord(manifest) && isRecord(manifest.devDependencies) ? manifest.devDependencies : {}),
        ...(isRecord(manifest) && isRecord(manifest.optionalDependencies) ? manifest.optionalDependencies : {}),
    };
    const watchedAuthProvider = env.OR3_PLUGIN_WATCH_ROOT ? 'or3-provider-basic-auth' : null;
    for (const name of Object.keys(dependencies).filter((name) =>
        /^or3-provider-[a-z0-9-]+$/.test(name) && (!watchedAuthProvider || name === watchedAuthProvider)
    ).sort()) {
        if (name === 'or3-provider-sqlite' && env.OR3_PROJECT_SQLITE_SOURCE) {
            // No fallback to the pre-inbox package for an explicit checkout.
            modules[`${name}/nuxt`] = await buildInboxSqlite(
                resolve(projectRoot, env.OR3_PROJECT_SQLITE_SOURCE), build,
            );
            continue;
        }
        const root = resolve(projectRoot, '..', name);
        try {
            const parsedLocal: unknown = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
            if (!isRecord(parsedLocal)) throw new Error('sibling package manifest is invalid');
            const local = parsedLocal;
            if (local.name !== name) throw new Error('sibling package name does not match');
            if (name === 'or3-provider-convex' && local.version !== dependencies[name]) {
                throw new Error(`sibling Convex version ${String(local.version)} does not match the installed host pin ${String(dependencies[name])}`);
            }
            const exports = isRecord(local.exports) ? local.exports : {};
            const nuxtExport = isRecord(exports['./nuxt']) ? exports['./nuxt'] : {};
            const entry = nuxtExport.import;
            if (typeof entry !== 'string' || !entry.startsWith('./dist/')) {
                throw new Error('package does not export a built Nuxt module');
            }
            await build(root, name);
            const modulePath = resolve(root, entry);
            if (!existsSync(modulePath)) throw new Error('build did not produce the Nuxt module');
            modules[`${name}/nuxt`] = modulePath;
            console.log(`[or3-local] ${name}@${local.version}: ${modulePath}`);
        } catch (error) {
            if (name === watchedAuthProvider) {
                throw new Error(`Plugin development needs the local ${name} source checkout: ${error instanceof Error ? error.message : String(error)}`);
            }
            console.warn(`[or3-local] ${name}: using installed package. Local provider unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return modules;
}
