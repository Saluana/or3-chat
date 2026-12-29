/**
 * Where to look for agents. A Mac app opened from Finder only sees the system folders, so this adds
 * the folders agents are usually installed in and asks the person's login shell once.
 */

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { codexAdapterUsable } from './detector.ts';
import { findExecutable, nodeFsProbe, safePathEntries } from './executables.ts';
import { managedAgentsDir, managedBinDir } from './managed.ts';

type Env = Record<string, string | undefined>;

const SYSTEM_FOLDERS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const LOGIN_SHELL_TIMEOUT_MS = 3000;
const BEGIN = '__OR3_PATH__';
const END = '__OR3_END__';

/** Existing folders only, in the order they should be searched. */
export function knownAgentFolders(homeDir: string): string[] {
    const home = (...parts: string[]) => path.join(homeDir, ...parts);
    const nvm = home('.nvm', 'versions', 'node');
    const nvmVersions = nodeFsProbe
        .listDirectory(nvm)
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
        .map((version) => path.join(nvm, version, 'bin'));
    return [
        home('.local', 'bin'),
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        home('.vite-plus', 'bin'),
        home('.bun', 'bin'),
        home('.npm-global', 'bin'),
        home('.npm-packages', 'bin'),
        home('.volta', 'bin'),
        home('.openclaw', 'bin'),
        home('Library', 'pnpm'),
        home('.local', 'share', 'pnpm'),
        home('.yarn', 'bin'),
        home('.deno', 'bin'),
        home('.cargo', 'bin'),
        home('.asdf', 'shims'),
        home('.local', 'share', 'mise', 'shims'),
        home('Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
        home('.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
        home('.fnm', 'aliases', 'default', 'bin'),
        ...nvmVersions,
        '/opt/local/bin',
        path.join(managedAgentsDir(homeDir), 'openclaw', 'bin'),
    ].filter((folder) => nodeFsProbe.isDirectory(folder));
}

/**
 * Ask the login shell for its PATH. A noisy, slow or broken shell setup must not matter: only the
 * marked lines are read, and the whole process group is killed at the time limit.
 */
export function loginShellPath(env: Env = process.env, options: { timeoutMs?: number } = {}): Promise<string[]> {
    const shell = env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : os.userInfo().shell || '/bin/zsh';
    // The same words work in sh, bash, zsh, fish and tcsh, and print nothing but PATH.
    const command = `/bin/echo ${BEGIN}; /usr/bin/printenv PATH; /bin/echo ${END}`;
    const flags = /csh$/.test(shell) ? ['-ic'] : ['-ilc'];
    const childEnv: Env = { PATH: SYSTEM_FOLDERS.join(':'), TERM: 'dumb', SHELL: shell };
    for (const name of ['HOME', 'USER', 'LOGNAME', 'LANG', 'ZDOTDIR', 'XDG_CONFIG_HOME', 'TMPDIR']) {
        if (env[name] !== undefined) childEnv[name] = env[name];
    }
    return new Promise((resolve) => {
        let output = '';
        let done = false;
        let child: ReturnType<typeof spawn> | undefined;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                if (child?.pid) process.kill(-child.pid, 'SIGKILL');
            } catch {
                // Already gone.
            }
            child?.stdout?.destroy();
            const end = output.lastIndexOf(END);
            const begin = output.lastIndexOf(BEGIN, end);
            resolve(begin < 0 || end < 0 ? [] : safePathEntries(output.slice(begin + BEGIN.length, end).trim()));
        };
        const timer = setTimeout(finish, options.timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
        try {
            // A new session: no controlling terminal to stop it, and one group to kill.
            child = spawn(shell, [...flags, command], {
                detached: true,
                stdio: ['ignore', 'pipe', 'ignore'],
                env: childEnv as NodeJS.ProcessEnv,
                cwd: env.HOME || os.homedir(),
            });
        } catch {
            finish();
            return;
        }
        child.on('error', finish);
        child.stdout!.on('data', (chunk: Buffer) => {
            output = (output + chunk.toString('utf8')).slice(-64 * 1024);
            if (output.includes(END)) finish();
        });
        // A background job can hold the pipe open after the shell has gone.
        child.on('exit', () => setTimeout(finish, 100));
    });
}

export interface AgentSearchPathOptions {
    env?: Env;
    homeDir?: string;
    /** The bundled Node in the Mac app. Its folder is added last so `node` scripts can run. */
    nodePath?: string;
    /** The login shell's folders, from `loginShellPath`. */
    loginPath?: readonly string[];
}

export function agentSearchPath(options: AgentSearchPathOptions = {}): string {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
    const current = safePathEntries(env.PATH ?? '');
    const login = options.loginPath ?? [];
    const known = knownAgentFolders(homeDir);
    // Run from a terminal, its PATH is the person's own choice. From Finder it is only system folders.
    const fromTerminal = current.some((entry) => !SYSTEM_FOLDERS.includes(entry));
    const found = fromTerminal ? [...current, ...login, ...known] : [...login, ...known, ...current];
    const managed = managedBinDir(homeDir);
    const own = found.filter((entry) => entry !== managed);
    const nodeDir = path.dirname(options.nodePath ?? process.execPath);
    const entries = [...own, nodeDir];
    // The person's own working adapter wins. A missing or outdated one gives way to OR3's copy.
    const theirs = findExecutable('codex-acp', own.join(path.delimiter));
    if (theirs && codexAdapterUsable(theirs)) entries.push(managed);
    else entries.unshift(managed);
    return [...new Set(entries)].join(path.delimiter);
}

const remembered = new WeakMap<Env, { original: string; login: string[] }>();

/**
 * Set `env.PATH` so the connector and every agent it starts see the same folders. Call once at
 * startup, and again after an install: the login shell is only asked the first time.
 */
export async function useAgentSearchPath(env: Env = process.env, options: Omit<AgentSearchPathOptions, 'env' | 'loginPath'> = {}) {
    let state = remembered.get(env);
    if (!state) {
        state = { original: env.PATH ?? '', login: await loginShellPath(env) };
        remembered.set(env, state);
    }
    env.PATH = agentSearchPath({ ...options, env: { ...env, PATH: state.original }, loginPath: state.login });
    return env.PATH;
}
