import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, parseExpressionAt } from 'acorn';
import { applyPortableProfileToManifest, defineOr3PortableProfile, PORTABLE_PROFILE_ID } from '../../plugin-sdk/src/profile.ts';
import starter from '../../plugin-sdk/templates/portable-v1/.authoring/profile.config.mjs' with { type: 'text' };
import generator from '../../plugin-sdk/templates/portable-v1/.authoring/generate.mjs' with { type: 'text' };
import { isSemverVersion, parseManifestV2 } from './contracts.mjs';

const config = '.authoring/profile.config.mjs';
const generate = '.authoring/generate.mjs';
const manifest = 'or3.manifest.json';
const options = { ecmaVersion: 'latest', sourceType: 'module' };
const error = (code, message) => Object.assign(new Error(message), { code });
const unsupported = () => error('version-unsupported',
    'This helper supports the standard portable-v1 starter. Edit your version source and regenerate the descriptors with your project tools.');
const drift = (file) => error('version-drift',
    file + ' differs from the authoring configuration. Reconcile the descriptors before changing versions.');
const stableJson = (value) => JSON.stringify(value, null, 2) + '\n';

// Inspect syntax only. Never import the publisher's JS, evaluate expressions,
// call getters, run lifecycle hooks or spawn the project's generator.
function frozenObject(program, name) {
    const declaration = program.body.find((statement) =>
        statement.type === 'ExportNamedDeclaration' && statement.declaration?.kind === 'const' &&
        statement.declaration.declarations.length === 1 && statement.declaration.declarations[0].id.name === name);
    const call = declaration?.declaration.declarations[0].init;
    if (call?.type !== 'CallExpression' || call.callee.computed || call.callee.object?.name !== 'Object' ||
        call.callee.property?.name !== 'freeze' || call.arguments.length !== 1 || call.arguments[0].type !== 'ObjectExpression') {
        throw unsupported();
    }
    return call.arguments[0];
}

function propertyName(property) {
    if (property.type !== 'Property' || property.computed || property.shorthand || property.kind !== 'init') throw unsupported();
    const key = property.key.name ?? property.key.value;
    if (typeof key !== 'string' || key === '__proto__') throw unsupported();
    return key;
}

function literal(node) {
    if (node?.type === 'Literal' && !node.regex && !node.bigint) return node.value;
    if (node?.type === 'ArrayExpression') return node.elements.map(literal);
    if (node?.type === 'Identifier' && node.name === 'PORTABLE_FEATURE_ID') return PORTABLE_PROFILE_ID;
    if (node?.type !== 'ObjectExpression') throw unsupported();
    const result = {};
    for (const property of node.properties) {
        const key = propertyName(property);
        if (Object.hasOwn(result, key)) throw unsupported();
        result[key] = literal(property.value);
    }
    return result;
}

// Compare the shipped generator and authoring module outside the two editable
// data objects, allowing comments, quote choices and formatting changes.
function shape(program, editable = []) {
    return JSON.stringify(program, (key, value) => {
        if (key === 'start' || key === 'end' || key === 'raw') return undefined;
        return editable.includes(value) ? null : value;
    });
}

function authoring(source) {
    const program = parse(source, options);
    const base = frozenObject(program, 'baseManifest');
    const profile = frozenObject(program, 'authoringConfig');
    return { base, profile, structure: shape(program, [base, profile]) };
}

function replaceVersion(text, object, from, version) {
    const fields = object.properties.filter(property => propertyName(property) === 'version');
    const node = fields[0]?.value;
    if (fields.length !== 1 || node.type !== 'Literal' || node.value !== from) throw unsupported();
    const quote = text[node.start];
    return text.slice(0, node.start) + quote + version + quote + text.slice(node.end);
}

function edits(source, version) {
    const data = authoring(source[config]);
    if (data.structure !== authoring(starter).structure) throw unsupported();
    const base = literal(data.base);
    const from = base.version;
    if (!isSemverVersion(from) || base.trust !== 'isolated-client' || base.runtime?.client?.entry !== 'client.mjs' ||
        base.runtime.server || typeof base.id !== 'string') throw unsupported();
    if (shape(parse(source[generate], options)) !== shape(parse(generator.replaceAll('or3.example-plugin', base.id), options))) {
        throw unsupported();
    }
    const profile = defineOr3PortableProfile(literal(data.profile));
    if (profile.policy.profile !== PORTABLE_PROFILE_ID) throw unsupported();
    for (const [name, content] of Object.entries(profile.files)) {
        if (source[name] !== content) throw drift(name);
    }
    const current = applyPortableProfileToManifest(base, profile);
    if (source[manifest] !== stableJson(current)) throw drift(manifest);
    const next = applyPortableProfileToManifest({ ...base, version }, profile);
    const facts = parseManifestV2(next);
    if (!facts.ok || facts.value.profile !== PORTABLE_PROFILE_ID) throw unsupported();

    const example = frozenObject(parse(source['client.mjs'], options), 'exampleManifest');
    const client = literal(example);
    if (client.id !== base.id || client.version !== from) throw drift('client.mjs');
    const pkg = source['package.json'];
    if (JSON.parse(pkg)?.version !== from) throw drift('package.json');
    if (from === version) throw error('version-unchanged', 'Choose a different version. The project already uses ' + version + '.');
    return {
        from,
        changes: {
            [config]: replaceVersion(source[config], data.base, from, version),
            [manifest]: stableJson(next),
            'client.mjs': replaceVersion(source['client.mjs'], example, from, version),
            'package.json': replaceVersion(pkg, parseExpressionAt(pkg, 0, options), from, version),
        },
    };
}

function read(root, name) {
    const path = join(root, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) {
        throw error('version-file', 'Expected a regular, unlinked file up to 1 MiB at ' + name + '.');
    }
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)), mode: info.mode & 0o777 };
}

function checkDirectories(root) {
    for (const directory of [root, join(root, '.authoring')]) {
        if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
            throw error('version-directory', 'Choose the real starter directory with a regular .authoring directory.');
        }
    }
}

// Stage every replacement and backup beside its destination before the first
// rename. Recheck all inputs, and restore completed replacements on failure.
function writeChanges(root, original, changes) {
    const files = Object.keys(changes);
    const nonce = randomUUID();
    const staged = new Set();
    const applied = [];
    const path = name => join(root, name);
    const temp = (name, kind) => path(name) + '.' + nonce + '.' + kind;
    try {
        for (const name of files) {
            for (const [kind, content] of [['old', original[name]], ['new', changes[name]]]) {
                const dest = temp(name, kind);
                writeFileSync(dest, content, { flag: 'wx', mode: read(root, name).mode });
                staged.add(dest);
            }
        }
        checkDirectories(root);
        for (const [name, text] of Object.entries(original)) {
            if (read(root, name).text !== text) throw drift(name);
        }
        for (const name of files) {
            renameSync(temp(name, 'new'), path(name));
            applied.push(name);
        }
    } catch (cause) {
        const retained = [];
        for (const name of applied.reverse()) {
            try {
                if (read(root, name).text !== changes[name]) throw drift(name);
                renameSync(temp(name, 'old'), path(name));
            } catch {
                staged.delete(temp(name, 'old'));
                retained.push(temp(name, 'old'));
            }
        }
        if (retained.length) throw error('version-recovery', 'Review original files preserved at ' + retained.join(', '));
        if (cause.code?.startsWith('version-')) throw cause;
        throw error('version-write', 'Could not update the starter. Check file permissions and retry.');
    } finally {
        for (const file of staged) rmSync(file, { force: true });
    }
}

/** Local changes only. No Git operation, tag, release, build or upload. */
export async function changeVersion({ root = '.', version, write = false }) {
    if (!isSemverVersion(version)) throw error('version-invalid', 'Use a semantic version such as 1.2.3 or 1.2.3-beta.1.');
    if (typeof root !== 'string' || !root.trim() || root.includes('\0') || typeof write !== 'boolean') throw unsupported();
    checkDirectories(resolve(root));
    const directory = realpathSync(root);
    const names = [config, generate, manifest, 'or3.package-policy.json', 'or3.setup.json', 'client.mjs', 'package.json'];
    let source, plan;
    try {
        source = Object.fromEntries(names.map(name => [name, read(directory, name).text]));
        plan = edits(source, version);
    } catch (cause) {
        if (cause.code?.startsWith('version-')) throw cause;
        throw unsupported();
    }
    if (write) writeChanges(directory, source, plan.changes);
    return {
        status: write ? 'updated' : 'preview', from: plan.from, version, files: Object.keys(plan.changes),
        next: write ? 'Review the changes, run your tests and commit before preparing a new candidate.'
            : 'Review these files and repeat the command with --write to change them.',
    };
}
