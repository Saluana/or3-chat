/** Install reviewed, integrity-locked packages without reading personal npm settings or running package scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { InstallError } from '../../../agent-link/src/contract/index.ts';
import { writeFileAtomic } from './files.ts';
import { runProgram } from './process.ts';
import { childEnv, installFailure, type Context } from './shared.ts';

const NPM_TIMEOUT_MS = 30 * 60 * 1000;

/** npm ships next to Node: `<prefix>/bin/node` and `<prefix>/lib/node_modules/npm`. */
function findNpm(nodePath: string): string | undefined {
    const nodes = [nodePath];
    try {
        nodes.push(fs.realpathSync(nodePath));
    } catch {
        // A missing Node fails below.
    }
    return nodes
        .flatMap((node) => [
            path.join(path.dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
            path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ])
        .find((candidate) => fs.existsSync(candidate));
}

export async function installLockedPackages(
    context: Context, staging: string, cache: string,
    source: { packageJson: object; lockfile: object; registry: string },
    signal: AbortSignal, omitOptional = false,
) {
    const npm = context.options.npmCliPath ?? findNpm(context.nodePath);
    if (!npm || !fs.existsSync(npm)) {
        throw new InstallError("OR3 couldn't find the tool it installs with. Reinstall OR3 and try again.");
    }
    const home = path.join(staging, '.home');
    fs.mkdirSync(home, { mode: 0o700 });
    writeFileAtomic(path.join(staging, 'package.json'), JSON.stringify(source.packageJson));
    writeFileAtomic(path.join(staging, 'package-lock.json'), JSON.stringify(source.lockfile));
    // Empty settings files, so the person's own .npmrc is never read.
    const userConfig = path.join(home, 'user.npmrc');
    const globalConfig = path.join(home, 'global.npmrc');
    fs.writeFileSync(userConfig, '');
    fs.writeFileSync(globalConfig, '');

    const result = await runProgram(
        context.nodePath,
        [
            npm,
            'ci',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--omit=dev',
            ...(omitOptional ? ['--omit=optional'] : []),
            `--userconfig=${userConfig}`,
            `--globalconfig=${globalConfig}`,
            `--cache=${cache}`,
            `--registry=${source.registry}`,
            '--no-update-notifier',
            '--fetch-retries=2',
            // npm's own pauses add up to over a minute before a person hears there is no internet.
            '--fetch-retry-mintimeout=2000',
            '--fetch-retry-maxtimeout=10000',
            '--loglevel=error',
        ],
        { cwd: staging, env: childEnv(context, { HOME: home }), signal, timeoutMs: NPM_TIMEOUT_MS },
    );
    if (result.code !== 0) throw installFailure(new Error(result.stderr));
}
