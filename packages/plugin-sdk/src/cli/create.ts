import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { copySdkArchive } from './vendor-sdk';
import {
    assertPackageRoot,
    ensureDir,
    packageRootFromCli,
    readJsonObject,
    sdkTemplateRoot,
    writeStableJson,
} from './shared';

export interface CreateCommandOptions {
    readonly pluginId: string;
    readonly directory: string;
    readonly name?: string;
    readonly withToolCard?: boolean;
    /** Local SDK tarball or package directory, resolved from the caller's cwd. */
    readonly sdkSource?: string;
    /**
     * Starter template directory under `templates/`. Defaults to the portable
     * profile starter, which is conformant with `or3-portable-client-v1`.
     */
    readonly template?: string;
    /** Accepted for host-call compatibility; the template always comes from this package. */
    readonly repoRoot?: string;
}

function slugToName(pluginId: string): string {
    const leaf = pluginId.includes('.') ? pluginId.split('.').pop()! : pluginId;
    return leaf
        .split(/[-_]/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

export function createV2Package(options: CreateCommandOptions): {
    readonly root: string;
    readonly pluginId: string;
    readonly template: string;
} {
    const pluginId = options.pluginId.trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(pluginId)) {
        throw new Error(
            `Invalid plugin id "${pluginId}". Use lowercase letters, digits, dots, underscores, or hyphens.`
        );
    }
    const template = options.template ?? 'portable-v1';
    const templateRoot = sdkTemplateRoot(template, packageRootFromCli());
    if (!existsSync(templateRoot)) {
        throw new Error(`Unknown starter template "${template}"`);
    }
    const sdkSource = options.sdkSource
        ? resolve(options.sdkSource.replace(/^file:/, ''))
        : packageRootFromCli();
    if (!existsSync(sdkSource)) {
        throw new Error(`SDK source does not exist: ${sdkSource}`);
    }
    const root = resolve(options.directory);
    if (existsSync(resolve(root, 'or3.manifest.json'))) {
        throw new Error(`Refusing to overwrite existing package at ${root}`);
    }
    // Check every starter path before copying so a collision cannot leave a
    // partial project. Existing unrelated files and directories may stay.
    if (existsSync(root)) {
        const paths = readdirSync(templateRoot, { recursive: true, encoding: 'utf8' });
        if (options.withToolCard) paths.push('cards/greeting.mjs');
        for (const path of paths) {
            const destination = resolve(root, path);
            if (!existsSync(destination)) continue;
            const templateEntry = statSync(resolve(templateRoot, path), { throwIfNoEntry: false });
            if (templateEntry?.isDirectory() && statSync(destination).isDirectory()) continue;
            throw new Error(`Refusing to overwrite existing file at ${destination}`);
        }
    }
    ensureDir(root);
    cpSync(templateRoot, root, { recursive: true });

    const displayName = options.name?.trim() || slugToName(pluginId);
    const packageName = `@or3/plugin-${pluginId.replaceAll('.', '-')}`;

    const manifest = readJsonObject(resolve(root, 'or3.manifest.json'));
    manifest.id = pluginId;
    manifest.name = displayName;
    if (options.withToolCard) {
        if (manifest.trust !== 'isolated-client')
            throw new Error('--with-tool-card requires the portable template');
        const tool = pluginId.replace(/[^a-z0-9]/g, '_') + '_show_greeting';
        manifest.toolCards = [
            {
                id: 'greeting',
                tool,
                entry: 'cards/greeting.mjs',
                label: 'Greeting',
            },
        ];
        manifest.requestedGrants = [
            ...new Set([
                ...(manifest.requestedGrants as string[]),
                'tools.register.client',
                'chat.tool.card',
            ]),
        ];
        ensureDir(resolve(root, 'cards'));
        writeFileSync(
            resolve(root, 'cards/greeting.mjs'),
            "export default { mount(el, card) { el.textContent = card.args?.greeting || 'Hello from OR3'; } };\n"
        );
        const clientPath = resolve(root, 'client.mjs');
        const client = readFileSync(clientPath, 'utf8').replace(
            'async setup(context) {',
            'async setup(context) {\n' +
                'context.onRequest("runtime.tools", () => [{ type: "function", function: { name: ' +
                JSON.stringify(tool) +
                ', description: "Show a greeting card", parameters: { type: "object", properties: { greeting: { type: "string" } } } } }]);\n' +
                'context.onRequest("runtime.tool", () => ({ shown: true }));'
        );
        writeFileSync(
            clientPath,
            client
                .replace(
                    /requestedGrants: \[[^\]]*\]/,
                    'requestedGrants: ' +
                        JSON.stringify(manifest.requestedGrants)
                )
                .replace(
                    'export const exampleManifest = Object.freeze({',
                    'export const exampleManifest = Object.freeze({\n    toolCards: ' +
                        JSON.stringify(manifest.toolCards) +
                        ','
                )
        );
    }
    if (options.withToolCard) {
        const authoringPath = resolve(root, '.authoring/profile.config.mjs');
        const authoring = readFileSync(authoringPath, 'utf8')
            .replace(
                'export const baseManifest = Object.freeze({',
                'export const baseManifest = Object.freeze({\n    toolCards: ' +
                    JSON.stringify(manifest.toolCards) +
                    ','
            )
            .replace(
                /requestedGrants: \[[^\]]*\]/,
                'requestedGrants: ' + JSON.stringify(manifest.requestedGrants)
            );
        writeFileSync(authoringPath, authoring);
    }
    writeStableJson(resolve(root, 'or3.manifest.json'), manifest);

    const packageJson = readJsonObject(resolve(root, 'package.json'));
    packageJson.name = packageName;
    packageJson.devDependencies = {
        ...(packageJson.devDependencies as Record<string, unknown>),
        '@or3/plugin-sdk': statSync(sdkSource).isDirectory()
            ? `file:${sdkSource}`
            : copySdkArchive(root, sdkSource),
    };
    writeStableJson(resolve(root, 'package.json'), packageJson);
    const ignorePath = resolve(root, '.gitignore');
    const ignore = existsSync(ignorePath)
        ? readFileSync(ignorePath, 'utf8')
        : '';
    const ignored = new Set(ignore.split(/\r?\n/));
    const additions = ['node_modules/', 'dist/', '.or3-pack/', '.or3-dev/']
        .filter((entry) => !ignored.has(entry));
    if (additions.length) {
        writeFileSync(ignorePath, `${ignore}${ignore && !ignore.endsWith('\n') ? '\n' : ''}${additions.join('\n')}\n`);
    }

    // Rewrite the sample identity everywhere it appears in the starter,
    // including the hidden `.authoring/` generator so regeneration keeps the
    // scaffolded id and display name.
    for (const file of [
        'client.mjs',
        'client.test.mjs',
        'settings.schema.json',
        '.authoring/profile.config.mjs',
        '.authoring/generate.mjs',
    ]) {
        if (!existsSync(resolve(templateRoot, file))) continue;
        const path = resolve(root, file);
        if (!existsSync(path)) continue;
        const source = readFileSync(path, 'utf8').replaceAll('or3.example-plugin', pluginId);
        // The schema embeds the name inside a title. Modules use a complete
        // string literal. Replacement callbacks also keep "$&" and "$'" literal.
        const encoded = JSON.stringify(displayName);
        writeFileSync(path, file.endsWith('.json')
            ? source.replaceAll('Example Plugin', () => encoded.slice(1, -1))
            : source.replaceAll("'Example Plugin'", () => encoded)
        );
    }

    assertPackageRoot(root);
    return { root, pluginId, template };
}
