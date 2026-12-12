import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export interface SourceOptions {
    /** Local watch mode can see new source files, but its receipt can never qualify. */
    readonly development?: boolean;
    /** Generated build directories aren't Git projects. Source candidates must be. */
    readonly requireTrackedManifest?: boolean;
}

/**
 * Ask Git for the allowlist, rather than guessing at ignore rules. This handles
 * nested repositories, worktrees, negated patterns, global excludes and paths
 * with newlines. A broken Git checkout must not fall back to uploading everything.
 */
export function gitSourceInventory(
    root: string,
    options: SourceOptions = {}
): {
    files: Set<string>;
    tracked: Set<string>;
    ignored: Set<string>;
} | null {
    const canonical = realpathSync(root);
    let cursor = canonical;
    while (!existsSync(join(cursor, '.git'))) {
        const parent = dirname(cursor);
        if (parent === cursor) return null; // Standalone, non-Git local development.
        cursor = parent;
    }
    const list = (...flags: string[]) => {
        try {
            const listing = execFileSync('git', ['ls-files', '-z', ...flags, '--', '.'], {
                cwd: root,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                maxBuffer: 16 * 1024 * 1024,
            });
            return listing.split('\0').filter(Boolean);
        } catch {
            throw new Error(
                'Cannot list Git inputs for this plugin. Check the checkout and Git access before packaging.'
            );
        }
    };
    const tracked = new Set(list('--cached'));
    // --cached alone still lists files added before a privacy rule was created.
    const ignored = new Set(list('--cached', '--ignored', '--exclude-standard'));
    const files = new Set([...tracked].filter((file) => !ignored.has(file)));
    if (options.development) {
        for (const file of list('--others', '--exclude-standard')) files.add(file);
    }
    if (ignored.has('or3.manifest.json')) {
        throw new Error(
            'The tracked or3.manifest.json matches a Git ignore rule. Remove the matching rule before packaging.'
        );
    }
    if (!files.has('or3.manifest.json')) {
        // Existing callers also validate/build generated packages under ignored
        // output directories (e.g. build/packages). They are not release inputs.
        if (!options.requireTrackedManifest && !tracked.size && !files.size) {
            if (cursor !== canonical) {
                try {
                    execFileSync('git', ['check-ignore', '-q', '--', '.'], {
                        cwd: root,
                        stdio: 'ignore',
                    });
                    return null;
                } catch {
                    // A newly scaffolded project may have no tracked files yet.
                }
            }
            if (!options.development) return gitSourceInventory(root, { development: true });
        }
        throw new Error(
            'Git does not include or3.manifest.json. Track the plugin files, or use candidate --development for a local preview.'
        );
    }
    return { files, tracked, ignored };
}

export function sourceInputs(root: string, options: SourceOptions = {}): ReadonlySet<string> | null {
    return gitSourceInventory(root, options)?.files ?? null;
}

/** The SDK reserves build directories only at the package root. */
export function isGeneratedRoot(name: string): boolean {
    return name === 'dist' || name === 'coverage' || name.startsWith('dist-') || name.startsWith('pack-');
}

export function isSensitiveSourceName(path: string): boolean {
    const name = path.split('/').pop() ?? path;
    return /secret|credential/i.test(name) && /\.([cm]?[jt]sx?|vue|svelte|css|html)$/i.test(name);
}

/** Keep in sync with Marketplace shared/validation/archive-safety.ts. The
 * installed SDK must run offline without an adjacent Marketplace checkout. */
export function isSecretFile(path: string): boolean {
    const parts = path.toLowerCase().split('/');
    const name = parts.pop() ?? '';
    return (
        parts.some((part) => ['.ssh', '.aws', '.gnupg', '.git'].includes(part)) ||
        /^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.envrc|\.env|\.dev\.vars)(?:\.|$)/.test(name) ||
        /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)(?:$|\.(?!pub$))/.test(name) ||
        /\.(?:env|pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx)$/.test(name) ||
        /^(?:.*[-_.])?service[-_]?account(?:[-_.].*)?\.json$/.test(name) ||
        (/secret|credential/.test(name) && !/\.([cm]?[jt]sx?|vue|svelte|css|html)$/.test(name))
    );
}

const signatures: readonly [string, RegExp][] = [
    ['secret-aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}/],
    [
        'secret-private-key',
        /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/,
    ],
    ['secret-openai-key', /\bsk-[A-Za-z0-9_-]{20}/],
    ['secret-github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{40})/],
    ['secret-slack-token', /\bxox[abpr]-[A-Za-z0-9-]{10}/],
    ['secret-stripe-key', /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16}/],
    ['secret-npm-token', /\bnpm_[A-Za-z0-9]{30}/],
    ['secret-google-key', /\bAIza[0-9A-Za-z_-]{35}/],
];

// Only literal values count. Variable references, settings examples and
// application code reading a token from the environment are ordinary inputs.
function placeholder(value: string) {
    return /^(?:\$|<|process\.env\.|Bun\.env\.|(?:YOUR|EXAMPLE|PLACEHOLDER|REPLACE|CHANGEME|DUMMY|REDACTED)(?:[_ .-]|$)|x+$|\*+$)/i.test(
        value
    );
}

export function scanCredentialText(text: string, filename = ''): string[] {
    const codes = signatures.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
    if (/(?:^|\/)bunfig\.toml$/i.test(filename)) {
        for (const line of text.split(/\r?\n/)) {
            if (line.trimStart().startsWith('#')) continue;
            const literals = line.matchAll(
                /\b(?:token|password|_authToken|_auth)["']?\s*=\s*["']([^"'\r\n]{1,512})["']/gi
            );
            const urls = line.matchAll(/https?:\/\/(?:[^:/@\s"']{0,128}:)?([^/@\s"']{1,512})@/gi);
            if ([...literals, ...urls].some((match) => match[1] && !placeholder(match[1]))) {
                codes.push('secret-registry-auth');
                break;
            }
        }
    }
    for (const match of text.matchAll(
        /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|secret[_-]?key)["']?\s{0,32}[:=]\s{0,32}["']([A-Za-z0-9+/_=.-]{20,512})["']/gi
    )) {
        const value = match[1];
        if (
            value &&
            !placeholder(value) &&
            /\d/.test(value) &&
            /[a-z]/i.test(value) &&
            new Set(value).size >= 10
        ) {
            codes.push('secret-literal');
            break;
        }
    }
    return codes;
}

export function containsCredentials(path: string, bytes: Uint8Array): boolean {
    if (scanCredentialText(path).length) return true;
    let tail = '';
    const decoder = new TextDecoder();
    for (let offset = 0; offset < bytes.length; offset += 32768) {
        const text = tail + decoder.decode(bytes.subarray(offset, offset + 32768)).replace(/\0/g, '');
        if (scanCredentialText(text, path).length) return true;
        tail = text.slice(-1024);
    }
    return false;
}

export function assertBundledInput(root: string, path: string, inputs?: ReadonlySet<string> | null) {
    if (!inputs) return;
    // Bun may present a symlink or the resolved target. Check the actual
    // bytes in either case. Hoisted dependencies can live above this package.
    const file = relative(realpathSync(root), realpathSync(path)).split(sep).join('/');
    if (/^(?:\.\.\/)*node_modules\//.test(file)) return;
    const parts = file.split('/');
    const reason = file.startsWith('../')
        ? 'Move the source inside the plugin or use an installed dependency.'
        : parts.some((part) => part === '.or3' || part === '.or3-dev')
          ? 'Remove the private metadata import.'
          : isSecretFile(file)
            ? 'Remove the credential import.'
            : parts.length > 1 && isGeneratedRoot(parts[0]!)
              ? 'Move the source out of the generated output directory.'
              : !inputs.has(file)
                ? 'Check Git ignore rules and the marketplace-check inventory, or use --development for new local files.'
                : null;
    if (reason) throw new Error(`Bundled input "${file}" is excluded. ${reason}`);
}

/** Guard imports as well as files copied directly into the built package. */
export function bundleInputGuard(root: string, inputs?: ReadonlySet<string> | null) {
    if (!inputs) return [];
    return [
        {
            name: 'or3-source-inputs',
            setup(build: {
                onLoad(options: { filter: RegExp }, callback: (args: { path: string }) => void): void;
            }) {
                build.onLoad({ filter: /.*/ }, ({ path }) => {
                    assertBundledInput(root, path, inputs);
                });
            },
        },
    ];
}
