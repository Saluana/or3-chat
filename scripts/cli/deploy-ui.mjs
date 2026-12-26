import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const uiPath = /^app\/(?:(?:components|pages|layouts)\/.+\.vue|(?:assets|theme)\/.+\.(?:css|scss|png|webp|avif|jpe?g|woff2))$/;

function git(...args) {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function checkout() {
    if (git('branch', '--show-current').trim() !== 'production') {
        throw new Error('Switch to the production branch for UI deployment.');
    }
    if (git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) {
        throw new Error('The working tree must be clean, including untracked files.');
    }
    return git('rev-parse', 'HEAD').trim();
}

function changes(base, head, reviewedVue) {
    if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid base commit');
    console.log('Base', base);
    console.log('Head', head);
    try {
        git('merge-base', '--is-ancestor', base, head);
    } catch {
        throw new Error('Base must be a known ancestor of HEAD.');
    }
    // Disable rename detection to check both sides of every move.
    const fields = git('diff', '--raw', '-z', '--no-renames', '--no-ext-diff',
        '--ignore-submodules=none', base, head, '--').split('\0');
    fields.pop();
    if (!fields.length) {
        console.log('No changes to deploy.');
        return null;
    }
    const lint = [];
    let blocked = false;
    let needsReview = false;
    for (let i = 0; i < fields.length; i += 2) {
        const [before, after, , , status] = fields[i].slice(1).split(' ');
        const path = fields[i + 1];
        const allowed = [before, after].every(mode => ['000000', '100644'].includes(mode))
            && ['A', 'M', 'D'].includes(status) && uiPath.test(path)
            && !path.includes('/_shared/') && !path.includes('/__tests__/')
            && !path.includes('/_tests/');
        console.log(allowed ? 'UI' : 'BLOCK', status, JSON.stringify(path));
        if (allowed && path.endsWith('.vue')) {
            needsReview ||= reviewedVue !== head;
            if (status !== 'D') lint.push(path);
        }
        blocked ||= !allowed;
    }
    if (blocked) throw new Error('Full deployment required for blocked paths or file modes.');
    if (needsReview) {
        throw new Error('Vue requires review of the complete diff. After review append --reviewed-vue ' + head);
    }
    return lint;
}

const ssh = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'or3-gcp'];
const helper = '/usr/local/sbin/or3-ui';
const revision = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;

function command(name, ...args) {
    execFileSync(name, args, { stdio: 'inherit' });
}

function remote(...args) {
    // ssh passes arguments through a remote shell. Never pass user paths or free text.
    if (args.some(arg => !/^[a-z0-9:-]+$/.test(arg))) throw new Error('Invalid remote argument');
    return execFileSync('ssh', [...ssh, 'sudo', '-n', helper, ...args], { encoding: 'utf8' }).trim();
}

function status(action = 'status') {
    const state = JSON.parse(remote(action));
    if (!revision.test(state.current.commit) || !digest.test(state.current.id)) {
        throw new Error('Invalid hosted deployment receipt');
    }
    console.log(state);
    return state;
}

function activate(action, ...args) {
    if (!digest.test(args[0]) || (action === 'rollback' && !digest.test(args[1])) || (action === 'deploy' &&
        (!revision.test(args[1]) || !digest.test(args[2])))) throw new Error('Invalid image');
    // systemd owns the transaction even if the SSH session disconnects.
    command('ssh', ...ssh, 'sudo', '-n', 'systemd-run', '--wait', '--collect',
        '--unit=or3-ui-rollout', helper, action, ...args);
    const { current } = status();
    if (current.id !== args.at(-1)) throw new Error('Unexpected final image');
    if (action === 'rollback') {
        try {
            remote('check-live', current.id);
        } catch {
            throw new Error('Previous image restored locally. Public verification failed. Check the edge and rollout journal.');
        }
    }
}

function verifyPush(head) {
    if (checkout() !== head ||
        git('ls-remote', '--exit-code', 'origin', 'refs/heads/production').split('\t')[0] !== head) {
        throw new Error('HEAD must match the pushed production branch');
    }
}

const createdAt = image => // "2026-01-31 10:00:00 +0000 UTC"
    Date.parse(String(image.CreatedAt).replace(/^(\S+) (\S+) ([+-]\d\d)(\d\d).*$/, '$1T$2$3:$4')) || 0;

/**
 * Local UI image tags beyond the newest `keep`. Other tags are never selected.
 *
 * @param {{ Repository: string, Tag: string, CreatedAt: string }[]} images
 * @param {{ keep?: number, protect?: string[] }} [options]
 */
export function selectStaleUiImageTags(images, { keep = 3, protect = [] } = {}) {
    return images
        .filter(image => image.Repository === 'or3-production' && image.Tag.startsWith('ui-'))
        .sort((a, b) => createdAt(b) - createdAt(a))
        .slice(keep)
        .map(image => `${image.Repository}:${image.Tag}`)
        .filter(tag => !protect.includes(tag));
}

const localDocker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * Best effort: the deployment has already succeeded when this runs.
 *
 * @param {{ keep?: number, protect?: string[], docker?: (...args: string[]) => string }} [options]
 * @returns {string[]} the removed tags
 */
export function pruneLocalUiImages({ keep = 3, protect = [], docker = localDocker } = {}) {
    /** @type {string[]} */
    const removed = [];
    try {
        const images = docker('image', 'ls', '--format', '{{json .}}', 'or3-production')
            .split('\n').filter(Boolean).map(line => JSON.parse(line));
        for (const tag of selectStaleUiImageTags(images, { keep, protect })) {
            // Never forced: Docker refuses an image a container still uses.
            try { docker('rmi', tag); removed.push(tag); }
            catch { console.warn('Kept local image:', tag); }
        }
    } catch (error) {
        console.warn('Local image cleanup skipped:', error.message);
    }
    if (removed.length) console.log(`Removed ${removed.length} old local UI images.`);
    return removed;
}

function main(args) {
    const mode = args[0];
    let reviewedVue;
    if (['--apply', '--dry-run'].includes(mode) && args.at(-2) === '--reviewed-vue') {
        reviewedVue = args.pop();
        args.pop();
        if (!revision.test(reviewedVue)) throw new Error('Provide the full reviewed commit SHA.');
    }
    if (args.length === 1 && mode === '--status') return status();
    if (args.length === 1 && mode === '--rollback') {
        const state = status('rollback-status');
        if (!state.previous) throw new Error('No previous image');
        return activate('rollback', state.current.id, state.previous.id);
    }
    if (mode === '--dry-run' && (args.length === 1 ||
        (args.length === 3 && args[1] === '--base' && revision.test(args[2])))) {
        const head = checkout();
        if (args[2]) console.log('Offline preview. Live image and remote branch have not been verified.');
        const base = args[2] ?? status().current.commit;
        if (changes(base, head, reviewedVue)) console.log('Path check passed.');
        return;
    }
    if (mode !== '--apply' || args.length !== 1) {
        throw new Error('Use bun run deploy:ui --dry-run [--base <full SHA>] or --apply');
    }
    if (process.versions.node.split('.')[0] !== '24') throw new Error('Use Node 24');
    const head = checkout();
    verifyPush(head);
    const { current } = status('preflight');
    const lint = changes(current.commit, head, reviewedVue);
    if (!lint) return;
    command('bash', 'scripts/hosted/check.sh', current.commit, ...lint);
    verifyPush(head);
    const tag = 'or3-production:ui-' + head;
    const output = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
    if (!output('image', 'ls', '-q', tag)) command('bash', 'scripts/hosted/build.sh', head);
    const [meta] = JSON.parse(output('image', 'inspect', tag));
    if (!digest.test(meta.Id) || meta.Architecture !== 'amd64' || meta.Os !== 'linux' ||
        meta.Config.Labels?.['org.opencontainers.image.revision'] !== head) {
        throw new Error('Unexpected local build');
    }
    const cached = remote('cached', head, meta.Id);
    if (!['missing', 'cached'].includes(cached)) throw new Error('Invalid remote cache response');
    if (cached === 'missing') {
        command('bash', '-euo', 'pipefail', '-c',
            'docker image save "$1" | gzip -1 | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes or3-gcp sudo -n /usr/local/sbin/or3-ui receive "$2" "$1"',
            'transfer', meta.Id, head);
    }
    verifyPush(head);
    activate('deploy', current.id, head, meta.Id);
    // The VM keeps three releases; keep as many here.
    pruneLocalUiImages({ keep: 3, protect: [tag] });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
