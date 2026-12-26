import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createMarketplaceRequest, apiJson, marketplaceOrigin } from './api.mjs';
import { createAuth } from './auth.mjs';

export const DEFAULT_ORIGIN = typeof __OR3_DISTRIBUTION_ORIGIN__ === 'undefined'
    ? 'https://staging.marketplace.or3.chat' : __OR3_DISTRIBUTION_ORIGIN__;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const stringFlags = ['origin', 'source', 'candidate', 'trusted-package', 'source-archive', 'resume', 'revise', 'listing',
    'revision', 'credential-store', 'agent', 'out', 'timeout', 'expect-package', 'expect-source'];
const booleanFlags = ['draft', 'device', 'no-browser', 'non-interactive', 'json', 'yes', 'switch', 'wait', 'write', 'prepare', 'github'];
const commands = new Set(['login', 'logout', 'whoami', 'check', 'apply', 'status', 'link', 'skill', 'version']);

export function parseCommand(args) {
    let parsed;
    try {
        parsed = parseArgs({ args, allowPositionals: true, strict: true, tokens: true, options: {
            ...Object.fromEntries(stringFlags.map(key => [key, { type: 'string' }])),
            ...Object.fromEntries(booleanFlags.map(key => [key, { type: 'boolean' }])),
        } });
    } catch {
        fail('invalid-arguments', 'Check the command and flags with or3-marketplace --help.');
    }
    const flags = parsed.tokens.filter(item => item.kind === 'option').map(item => item.name);
    if (new Set(flags).size !== flags.length) fail('invalid-arguments', 'Give each option once.');
    const values = parsed.values;
    for (const option of stringFlags) {
        if (option in values && !values[option].trim()) fail('invalid-arguments', 'Provide a value for --' + option + '.');
    }
    const parts = parsed.positionals;
    let command = parts.shift();
    if (command === 'auth') {
        command = parts.shift();
        if (!['login', 'logout', 'status'].includes(command)) fail('invalid-arguments', 'Choose auth login, status or logout.');
        if (command === 'status') command = 'whoami';
    }
    if (!commands.has(command) && (values.source || values.resume || values['trusted-package'])) {
        if (command) parts.unshift(command);
        command = 'apply';
        if (parts.length) {
            if (values.candidate) fail('invalid-arguments', 'Choose one candidate directory.');
            values.candidate = parts.shift();
        }
    }
    if (!commands.has(command)) fail('invalid-arguments', 'Choose an or3-marketplace command. See --help.');
    const limit = ['login', 'logout', 'whoami'].includes(command) ? 0 : command === 'version' ? 2 : 1;
    if (parts.length > limit) fail('invalid-arguments', 'Too many arguments for ' + command + '.');
    const permitted = {
        login: ['device', 'switch'], logout: [], whoami: [],
        status: ['wait', 'timeout', 'source'], link: [], skill: ['agent'], version: ['write'],
        apply: ['source', 'candidate', 'trusted-package', 'source-archive', 'resume', 'revise', 'listing',
            'revision', 'draft', 'yes', 'device', 'wait', 'timeout', 'expect-package', 'expect-source'],
        check: ['source', 'candidate', 'trusted-package', 'source-archive', 'listing', 'prepare', 'out', 'github'],
    }[command];
    for (const flag of flags) {
        if (!['json', 'non-interactive', 'no-browser', 'credential-store', 'origin', ...permitted].includes(flag)) {
            fail('invalid-arguments', '--' + flag + ' does not apply to ' + command + '.');
        }
    }
    if (values.resume && (values.candidate || values['trusted-package'] || values['source-archive'] || values.revise || parts.length)) {
        fail('invalid-arguments', 'Resume the saved listing alone, or use --revise with new files.');
    }
    if (values.source && parts.length) fail('invalid-arguments', 'Choose a single project root.');
    if (values.draft && values.wait) fail('invalid-arguments', 'Choose --draft or --wait.');
    if (values.revision !== undefined && (!/^\d+$/.test(values.revision) || !Number.isSafeInteger(Number(values.revision)) || !values.resume)) {
        fail('invalid-arguments', 'Supply a saved listing revision with --resume <id> --revision <number>.');
    }
    if (values.timeout !== undefined && (!values.wait || !/^\d+$/.test(values.timeout) || Number(values.timeout) < 1 || Number(values.timeout) > 900)) {
        fail('invalid-arguments', 'Use --wait with a timeout of 1 to 900 seconds.');
    }
    const nonInteractive = Boolean(values.json || values['non-interactive'] || !process.stdin.isTTY || !process.stderr.isTTY);
    const pins = [values['expect-package'], values['expect-source']];
    if (pins.some(Boolean) && (values.resume || !pins.every(value => /^sha256-[a-f0-9]{64}$/.test(value)))) {
        fail('invalid-arguments', 'Supply both archive digests from check --prepare when uploading files.');
    }
    if (nonInteractive && values.yes && !values.resume && !pins.every(Boolean)) {
        fail('confirmation-required', 'Review check --prepare --json, then give --yes with --expect-package <archiveSha256> and --expect-source <sourceArchiveSha256>.');
    }
    const origin = marketplaceOrigin(values.origin ?? DEFAULT_ORIGIN);
    return { command, parts, values, origin, nonInteractive };
}

export function client({ values, origin, nonInteractive }, progress) {
    const device = values.device || (!nonInteractive && Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY));
    const auth = createAuth({ origin, nonInteractive, device, noBrowser: values['no-browser'], credentialStore: values['credential-store'], progress });
    const request = createMarketplaceRequest(async () => ({ authorization: await auth.authorization() }));
    async function send(operation) {
        try { return await operation(); }
        catch (cause) {
            if (cause.status === 401) throw Object.assign(new Error('This login is no longer active. Sign in again.'),
                { code: 'login-required', nextCommand: 'or3-marketplace login --origin ' + origin });
            if (cause instanceof TypeError || ['TimeoutError', 'AbortError'].includes(cause.name) ||
                ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ConnectionRefused', 'ConnectionClosed'].includes(cause.code)) {
                fail('network-error', 'Could not reach ' + origin + '. Retry with the same files to resume.');
            }
            throw cause;
        }
    }
    const api = {
        json: (method, path, body) => send(() => apiJson(request, origin, method, path, body)),
        put: (path, bytes) => send(async () => {
            const response = await request.put(origin + path, { timeout: 120_000,
                headers: { origin, 'content-type': 'application/octet-stream' }, data: bytes });
            if (!response.ok()) {
                let detail;
                try {
                    const data = JSON.parse(await response.text());
                    detail = data?.data?.error ?? data?.error ?? data;
                } catch { /* no readable error */ }
                throw Object.assign(new Error(detail?.message ?? 'The server did not accept the archive.'),
                    { code: detail?.code ?? 'upload-failed', status: response.status(), action: detail?.action });
            }
        }),
    };
    async function session() {
        let result;
        try { result = await api.json('GET', '/api/v1/developer/session'); }
        catch (cause) {
            // Older servers expose only the profile. A 401 never falls back.
            if (cause.status !== 404) throw cause;
            const profile = await api.json('GET', '/api/v1/developer/profile');
            result = { account: profile?.ownerUserId ?? profile?.namespace ?? null, session: null, profile };
        }
        if (!result || !('profile' in result)) fail('invalid-response', 'Could not confirm your marketplace account.');
        return result;
    }
    async function identity(login = false, auto = false) {
        if (login) await auth.login({ force: values.switch });
        let identity;
        try { identity = await session(); }
        catch (cause) {
            if (cause.code !== 'login-required' || !(login || (auto && !nonInteractive)) || values.switch) throw cause;
            await auth.login({ force: true });
            identity = await session();
        }
        const { profile } = identity;
        const nextAction = !profile ? 'create-profile' : profile.status !== 'active' ? 'contact-support'
            : profile.submissionEnabled ? 'prepare-draft' : profile.access === 'pending' ? 'await-access' : 'request-access';
        return { ...identity, status: 'signed-in', origin, nextAction, url: origin + '/developer' +
            (nextAction === 'request-access' ? '#access' : '') };
    }
    return { api, auth, identity };
}

export async function pluginAt(root) {
    try {
        const { id } = JSON.parse(await readFile(resolve(root, 'or3.manifest.json'), 'utf8'));
        if (typeof id === 'string' && id.length <= 128 && /^[a-z0-9.-]+$/.test(id)) return id;
    } catch { /* explain how to use an explicit ID */ }
    fail('project-required', 'Run inside a plugin directory or supply the submission ID.');
}

export function githubLink(root, origin) {
    const git = (...args) => {
        const result = spawnSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
        return result.status === 0 ? result.stdout.trim() : '';
    };
    // Parse the two public github.com forms. Never put an arbitrary remote
    // URL, credentials, local path or URL query into a browser link.
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(git('remote', 'get-url', 'origin'));
    const url = new URL('/developer/github', origin);
    const relative = git('rev-parse', '--show-prefix').replace(/\/$/, '');
    if (match && !/\/\.{1,2}$/.test(match[1])) {
        url.searchParams.set('repo', match[1]);
        if (/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(relative) && !relative.split('/').some(part => /^\.\.?$/.test(part))) {
            url.searchParams.set('root', relative);
        }
    }
    return url.href;
}

export async function waitForConfirmation(api, detail, values) {
    const until = Date.now() + (Number(values.timeout) || 180) * 1000;
    while (values.wait && detail.status === 'draft' && Date.now() < until) {
        await delay(Math.min(3000, until - Date.now()));
        const latest = await api.json('GET', '/api/v1/developer/submissions/' + detail.id);
        if (latest?.id !== detail.id || !latest.status) fail('invalid-response', 'Could not confirm submission status.');
        detail = latest;
    }
    return detail;
}
