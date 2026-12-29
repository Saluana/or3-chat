/**
 * Local agent detection. Reads only: it runs no program, writes nothing and
 * never opens credential files (only checks that they exist).
 */

import os from 'node:os';
import path from 'node:path';

import { isRecord } from '../contracts/index.ts';
import type { AgentCapabilities, AgentProtocol, WorkingDirectoryPolicy } from '../adapters/types.ts';
import { findExecutable, nodeFsProbe } from './executables.ts';
import type { FsProbe } from './executables.ts';
import { managedAgentsDir, managedBinDir, managedCodex, readManagedState } from './managed.ts';
import type { ManagedHermesState } from './managed.ts';
import {
    CODEX_ACP_PACKAGE,
    OPENCLAW_CHANNEL_ID,
    PROFILE_ID_PATTERN,
    REVIEWED_VERSIONS,
    getReviewedAgent,
} from './reviewed-catalog.ts';
import type { RecoveryAction, ReviewedAgentKey } from './reviewed-catalog.ts';
import { createWorkingDirectoryPolicy, evaluateWorkingDirectory, isWithinDirectory } from './working-directory.ts';

export interface DetectedAgentCard {
    agentKey: ReviewedAgentKey;
    displayName: string;
    hostName: string;
    profileId: string;
    profileLabel: string;
    protocol: AgentProtocol;
    status: 'ready' | 'missing_prerequisite';
    prerequisiteHint?: string;
    recoveryAction?: RecoveryAction;
    /** How to sign in again later, whatever the card's status is now. */
    signIn?: RecoveryAction;
    workingDirectory: WorkingDirectoryPolicy;
    effectiveAccessSummary: string;
    billingAccountSummary: string;
    dataDestinationSummary: string;
    capabilities: AgentCapabilities;
    capabilityNotes: string[];
    connectButtonLabel: string;
    /** What the owner calls this one agent. Absent when it has only the product's name. */
    agentName?: string;
    /** Its own picture: a small `data:image/png|jpeg|webp;base64,` address and nothing else. */
    avatar?: string;
    /** Read from installed package metadata. Absent when it cannot be read. */
    installedVersion?: string;
    /** Also listed in `capabilityNotes`. */
    versionWarning?: string;
}

export interface DetectLocalAgentsOptions {
    env?: Record<string, string | undefined>;
    pathOverride?: string;
    fsProbe?: FsProbe;
    homeDir?: string;
    hostName?: string;
    includeSimulated?: boolean;
}

interface Missing {
    hint: string;
    action: RecoveryAction;
}

interface VersionCheck {
    version?: string;
    warning?: string;
    missing?: Missing;
}

interface Profile {
    id: string;
    dir: string;
}

export interface OpenClawAgent {
    id: string;
    primary: boolean;
    name?: string;
    avatar?: string;
}

function validName(name: unknown): name is string {
    return typeof name === 'string' && !!name.trim() && name.length <= 80 &&
        // A joiner on its own holds emoji such as 👩‍💻 together.
        !/(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(name) && !/(?:^|\s)(?:~?|[a-z]:)[/\\]|^[a-z0-9_-]+\/[a-z0-9_-]+$/i.test(name.trim());
}

function validAvatar(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 64 * 1024) return false;
    const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(value);
    if (!match) return false;
    const bytes = Buffer.from(match[2]!, 'base64');
    if (bytes.length < 12 || bytes.toString('base64') !== match[2]) return false;
    if (match[1] === 'png') return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    if (match[1] === 'jpeg') return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
}

/** An ambiguous list is no more useful than an older gateway with no list. A bad name or picture is only left out. */
export function parseOpenClawAgents(value: unknown): OpenClawAgent[] {
    if (!isRecord(value) || !Array.isArray(value.agents) || value.agents.length > 64) return [];
    const agents: OpenClawAgent[] = [];
    const ids = new Set<string>();
    for (const item of value.agents) {
        if (!isRecord(item)) return [];
        const { id, primary, name, avatar } = item;
        if (typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id) || ids.has(id) ||
            typeof primary !== 'boolean' || (primary && agents.length > 0)) return [];
        ids.add(id);
        agents.push({ id, primary, ...(validName(name) && { name: name.trim() }), ...(validAvatar(avatar) && { avatar }) });
    }
    return agents;
}

/** Keep the primary's real id for the handshake only. Its public profile id never changes. */
export function openClawCards(card: DetectedAgentCard, agents: OpenClawAgent[], keepPrimary: boolean) {
    const entries: { card: DetectedAgentCard; expectedAgentId?: string }[] = [];
    if (!agents.length || (keepPrimary && !agents[0]?.primary)) entries.push({ card });
    for (const { id, primary, name, avatar } of agents) {
        entries.push({
            expectedAgentId: id,
            card: {
                ...card,
                ...(!primary && { profileId: card.profileId + '/' + id, profileLabel: id }),
                ...(name && { agentName: name }),
                ...(avatar && { avatar }),
            },
        });
    }
    return entries;
}

interface Context {
    env: Record<string, string | undefined>;
    pathValue: string;
    probe: FsProbe;
    homeDir: string;
}

export function defaultHostName(): string {
    return os.hostname().replace(/\.local$/i, '') || 'this computer';
}

/** `default` plus sibling profile directories that look real. */
function siblingProfiles(context: Context, base: string, rootDir: string, markers: string[]): Profile[] {
    const { probe, homeDir } = context;
    const profiles: Profile[] = [{ id: 'default', dir: rootDir }];
    for (const name of probe.listDirectory(homeDir).sort()) {
        if (!name.startsWith(`${base}-`)) continue;
        const id = name.slice(base.length + 1);
        const dir = path.join(homeDir, name);
        if (!PROFILE_ID_PATTERN.test(id) || id === 'default') continue;
        if (markers.some((marker) => probe.isFile(path.join(dir, marker)))) profiles.push({ id, dir });
    }
    // With no default setup, offer only the profiles that exist.
    const hasDefault = probe.isDirectory(rootDir);
    return !hasDefault && profiles.length > 1 ? profiles.slice(1) : profiles;
}

function hermesProfiles(context: Context): Profile[] {
    const { env, homeDir, probe } = context;
    const root = env.HERMES_HOME && path.isAbsolute(env.HERMES_HOME) ? env.HERMES_HOME : path.join(homeDir, '.hermes');
    const profilesDir = path.join(root, 'profiles');
    const named = probe
        .listDirectory(profilesDir)
        .sort()
        .filter((id) => id !== 'default' && PROFILE_ID_PATTERN.test(id) && probe.isDirectory(path.join(profilesDir, id)))
        .map((id) => ({ id, dir: path.join(profilesDir, id) }));
    return [{ id: 'default', dir: root }, ...named];
}

/** Only the top-level, single-line scalar Hermes writes in its small metadata file. */
function hermesName(probe: FsProbe, profile: Profile): string | undefined {
    const file = path.join(profile.dir, 'profile.yaml');
    if (probe.realPath(file) !== file) return;
    const text = probe.readTextFile(file, { canonical: true, maxBytes: 16 * 1024 });
    if (!text) return;
    const matches = [...text.matchAll(/^display_name:[ \t]+(.+)$/gm)];
    if (matches.length !== 1) return;
    const value = matches[0]![1]!.trim();
    let name: unknown;
    if (value.startsWith('"')) {
        try {
            name = JSON.parse(value);
        } catch {
            return;
        }
    } else if (/^'(?:[^']|'')*'$/.test(value)) {
        name = value.slice(1, -1).replaceAll("''", "'");
    } else if (!/^[!&*|>{}[\]'"#%@]|:\s/.test(value)) {
        name = value.replace(/\s+#.*$/, '');
    }
    return validName(name) ? name.trim() : undefined;
}

function codexProfiles(context: Context): Profile[] {
    const { env, homeDir } = context;
    const root = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(homeDir, '.codex');
    return siblingProfiles(context, '.codex', root, ['auth.json', 'config.toml']);
}

function openclawProfiles(context: Context): Profile[] {
    const root = path.join(context.homeDir, '.openclaw');
    return siblingProfiles(context, '.openclaw', root, ['openclaw.json']);
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

// Compare numeric identifiers by length first so even large prerelease numbers stay exact.
function compareIdentifier(a: string, b: string): number {
    if (a === b) return 0;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (numericA) {
        a = a.replace(/^0+(?=\d)/, '');
        b = b.replace(/^0+(?=\d)/, '');
        if (a === b) return 0;
        if (a.length !== b.length) return a.length - b.length;
    }
    return a < b ? -1 : 1;
}

export function compareVersions(a: string, b: string): number {
    // Build metadata has no precedence. A release sorts after all its prereleases.
    const parts = (version: string) => version.split('+', 1)[0]!.replace('-', '.').split('.');
    const left = parts(a);
    const right = parts(b);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const difference = compareIdentifier(left[index]!, right[index]!);
        if (difference) return difference;
    }
    if (left.length === 3 || right.length === 3) return right.length - left.length;
    return left.length - right.length;
}

/** Block what is known not to work; say so plainly when a version is merely unverified. */
function checkVersion(
    agentKey: keyof typeof REVIEWED_VERSIONS,
    label: string,
    version: string | undefined,
): VersionCheck {
    const reviewed = REVIEWED_VERSIONS[agentKey];
    if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
        return { warning: `${label} version could not be read, so compatibility is not verified.` };
    }
    const tooOld = compareVersions(version, reviewed.minimum) < 0;
    const tooNew = reviewed.unsupportedFrom && compareVersions(version, reviewed.unsupportedFrom) >= 0;
    if (tooOld || tooNew) {
        const supported = reviewed.unsupportedFrom
            ? `${reviewed.minimum} or newer, below ${reviewed.unsupportedFrom}`
            : `${reviewed.minimum} or newer`;
        const hint = `${label} ${version} is not supported. OR3 needs ${supported}.`;
        const action: RecoveryAction = {
            kind: 'update',
            label: `Install a supported ${label}`,
            instructions: `${hint} Change the installed version on this computer, then return to this card.`,
            requiresConfirmation: true,
        };
        return { version, missing: { hint, action } };
    }
    const unreviewed = reviewed.unreviewedFrom && compareVersions(version, reviewed.unreviewedFrom) >= 0;
    return {
        version,
        ...(unreviewed ? { warning: `${label} ${version} is newer than the version OR3 was reviewed with.` } : {}),
    };
}

/** Find the program's own package.json next to the resolved executable. */
function ownPackage(
    executable: string,
    probe: FsProbe,
    names: readonly string[],
): { name?: string; version?: string } | undefined {
    const resolved = probe.realPath(executable);
    if (!resolved) return undefined;
    let directory = path.dirname(resolved);
    for (let depth = 0; depth < 3; depth += 1) {
        const found = readJson(probe, path.join(directory, 'package.json'));
        if (found && names.includes(found.name as string)) return found as { name?: string; version?: string };
        directory = path.dirname(directory);
    }
    return undefined;
}

function readJson(probe: FsProbe, file: string): Record<string, unknown> | undefined {
    return parseJson(probe.readTextFile(file));
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
    try {
        const value: unknown = JSON.parse(text ?? 'null');
        return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

/** Hermes launchers and version metadata are small scripts, never arbitrary file contents. */
const HERMES_FILE_LIMIT = 256 * 1024;

function hermesVersion(executable: string, { probe, homeDir }: Context): string | undefined {
    // Establish the roots once. Neither an exec line nor a symlink may add another root.
    const launcherDir = probe.realPath(path.dirname(executable));
    const home = probe.realPath(homeDir);
    const allowed = home ? [path.join(home, '.hermes'), path.join(home, '.local')] : [];
    if (launcherDir && launcherDir !== path.parse(launcherDir).root) allowed.push(launcherDir);
    const resolve = (candidate: string) => {
        const file = probe.realPath(candidate);
        return file && allowed.some((root) => isWithinDirectory(file, root)) ? file : undefined;
    };
    const read = (candidate: string) => {
        const file = resolve(candidate);
        if (!file || !probe.isFile(file)) return undefined;
        const text = probe.readTextFile(file, { canonical: true, maxBytes: HERMES_FILE_LIMIT });
        return text === undefined ? undefined : { file, text };
    };

    const chain: Array<{ file: string; text: string }> = [];
    let next: string | undefined = executable;
    while (next) {
        if (chain.length >= 4) return undefined;
        const launcher = read(next);
        if (!launcher || chain.some(({ file }) => file === launcher.file)) return undefined;
        chain.push(launcher);
        next = /^exec[ \t]+(["']?)(\/[^"'\n]+\/hermes)\1[ \t]+"\$@"/m.exec(launcher.text)?.[2];
    }

    // Prefer the innermost script and its checkout to the outer wrapper.
    const roots = new Set<string>();
    for (const { file, text } of chain.reverse()) {
        for (const match of text.matchAll(/"(\/[^"\n]+)\/hermes"/g)) roots.add(match[1]!);
        const directory = path.dirname(file);
        const prefix = path.dirname(directory);
        roots.add(prefix);
        roots.add(path.dirname(prefix));
        roots.add(directory);
        const lib = resolve(path.join(prefix, 'lib'));
        if (lib && probe.isDirectory(lib)) {
            for (const python of probe.listDirectory(lib)) {
                roots.add(path.join(lib, python, 'site-packages'));
            }
        }
    }
    for (const root of roots) {
        const source = read(path.join(root, 'hermes_cli', '__init__.py'));
        if (!source) continue;
        // The stamp takes precedence over the Python package version, which can lag behind.
        const stamped = parseJson(read(path.join(root, 'install-stamp.json'))?.text)?.baseVersion;
        if (typeof stamped === 'string' && /^\d+\.\d+\.\d+/.test(stamped)) return stamped;
        const version = /^__version__\s*=\s*["']([^"']+)["']/m.exec(source.text)?.[1];
        if (version) return version;
    }
    return undefined;
}

function hermesMissing(context: Context, profile: Profile, check: VersionCheck): Missing | undefined {
    const entry = getReviewedAgent('hermes');
    const managed = readManagedState<ManagedHermesState>(context.homeDir, 'hermes', context.probe);
    if (managed?.incomplete) {
        return {
            hint: 'OR3 has not finished installing Hermes.',
            action: { ...entry.install!, label: 'Finish installing Hermes' },
        };
    }
    if (!findExecutable('hermes', context.pathValue, context.probe)) {
        return { hint: 'Hermes was not found on this computer.', action: entry.install! };
    }
    if (check.missing) return check.missing;
    // A fresh install already has the config files, so only a real sign-in counts.
    if (profile.id === 'default' && managed?.needsSignIn && !context.probe.isFile(path.join(profile.dir, 'auth.json'))) {
        return { hint: 'Hermes is installed. Sign in to start.', action: entry.signIn! };
    }
    const configured = ['auth.json', '.env', 'config.yaml'].some((file) =>
        context.probe.isFile(path.join(profile.dir, file)),
    );
    return configured ? undefined : { hint: 'Hermes has no provider set up in this profile.', action: entry.signIn! };
}

/** OR3's own start script for its copy of the adapter. */
function isManagedCodexLauncher(executable: string, homeDir: string): boolean {
    return executable === path.join(managedBinDir(homeDir), 'codex-acp');
}

/** Whether the person's own adapter can be used as it is. */
export function codexAdapterUsable(executable: string, probe: FsProbe = nodeFsProbe): boolean {
    const found = ownPackage(executable, probe, [CODEX_ACP_PACKAGE.name, ...CODEX_ACP_PACKAGE.deprecatedNames]);
    if (found?.name && CODEX_ACP_PACKAGE.deprecatedNames.includes(found.name)) return false;
    return !checkVersion('codex', 'The Codex adapter', found?.version).missing;
}

function codexMissing(context: Context, profile: Profile, check: VersionCheck): Missing | undefined {
    const entry = getReviewedAgent('codex');
    const executable = findExecutable('codex-acp', context.pathValue, context.probe);
    if (!executable) {
        return { hint: 'The Codex ACP adapter (codex-acp) is not installed.', action: entry.install! };
    }
    if (isManagedCodexLauncher(executable, context.homeDir)) {
        if (!managedCodex(context.homeDir, context.probe)) {
            return {
                hint: "OR3's copy of Codex is incomplete.",
                action: { ...entry.install!, kind: 'update', label: 'Install Codex again' },
            };
        }
    }
    const found = ownPackage(executable, context.probe, [CODEX_ACP_PACKAGE.name, ...CODEX_ACP_PACKAGE.deprecatedNames]);
    if (found?.name && CODEX_ACP_PACKAGE.deprecatedNames.includes(found.name)) {
        return {
            hint: `The installed adapter (${found.name}) is no longer maintained.`,
            action: { ...entry.install!, kind: 'update', label: 'Replace the Codex adapter' },
        };
    }
    if (check.missing) {
        return {
            hint: check.missing.hint,
            action: { ...entry.install!, kind: 'update', label: 'Update the Codex adapter' },
        };
    }
    const usesKeyring = /^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/m.test(
        context.probe.readTextFile(path.join(profile.dir, 'config.toml')) ?? '',
    );
    // API keys in the connector's environment are never passed to Codex, so they do not count.
    const signedIn = context.probe.isFile(path.join(profile.dir, 'auth.json')) || usesKeyring;
    if (signedIn) return undefined;
    // OR3's copy puts no `codex` command on the path, so there is nothing to copy and run.
    const { displayCommand, ...inApp } = entry.signIn!;
    const inAppOnly =
        isManagedCodexLauncher(executable, context.homeDir) && !findExecutable('codex', context.pathValue, context.probe);
    return { hint: 'Codex is not signed in for this profile.', action: inAppOnly ? inApp : entry.signIn! };
}

/** Installed plugin folders: hand-placed extensions, npm installs and linked paths. */
function openClawPlugins(context: { probe: FsProbe }, profile: { dir: string }, loadPaths: unknown): Array<{ id?: string; dir: string }> {
    const { probe } = context;
    const extensions = path.join(profile.dir, 'extensions');
    const found: Array<{ id?: string; dir: string }> = probe
        .listDirectory(extensions)
        .map((id) => ({ id, dir: path.join(extensions, id) }));
    const projects = path.join(profile.dir, 'npm', 'projects');
    for (const project of probe.listDirectory(projects)) {
        const modules = path.join(projects, project, 'node_modules');
        for (const name of probe.listDirectory(modules)) {
            const dir = path.join(modules, name);
            if (!name.startsWith('@')) found.push({ dir });
            else found.push(...probe.listDirectory(dir).map((scoped) => ({ dir: path.join(dir, scoped) })));
        }
    }
    for (const dir of Array.isArray(loadPaths) ? loadPaths : []) {
        if (typeof dir === 'string' && path.isAbsolute(dir)) found.push({ dir });
    }
    return found;
}

export function hasOpenClawChannel(
    context: { probe: FsProbe },
    profile: { dir: string; configPath?: string },
    { localOnly = false } = {},
): boolean {
    const { probe } = context;
    const config = readJson(probe, profile.configPath ?? path.join(profile.dir, 'openclaw.json')) as
        | {
              gateway?: { mode?: string };
              channels?: { or3?: { enabled?: boolean } };
              plugins?: {
                  enabled?: boolean;
                  entries?: Record<string, { enabled?: boolean } | null>;
                  allow?: unknown;
                  deny?: unknown;
                  load?: { paths?: unknown };
              };
          }
        | undefined;
    // Unreadable config: enablement cannot be confirmed.
    if (!config || config.channels?.or3?.enabled === false || config.plugins?.enabled === false) return false;
    if (localOnly && config.gateway?.mode !== undefined && config.gateway.mode !== 'local') return false;
    const { entries = {}, allow, deny, load } = config.plugins ?? {};
    const enabled = (id: string) =>
        /^[a-z0-9][a-z0-9_-]*$/i.test(id) &&
        Object.hasOwn(entries, id) &&
        entries[id]?.enabled !== false &&
        !(Array.isArray(allow) && allow.length && !allow.includes(id)) &&
        !(Array.isArray(deny) && deny.includes(id));
    const declaresChannel = (manifest: Record<string, unknown> | undefined) =>
        Array.isArray(manifest?.channels) && manifest.channels.includes(OPENCLAW_CHANNEL_ID);

    // Extension folders are named after their plugin; other installs name it in the manifest.
    const manifestAt = (dir: string) => readJson(probe, path.join(dir, 'openclaw.plugin.json'));
    return (
        Object.keys(entries).some(
            (id) => enabled(id) && declaresChannel(manifestAt(path.join(profile.dir, 'extensions', id))),
        ) ||
        openClawPlugins(context, profile, load?.paths).some(({ dir }) => {
            const manifest = manifestAt(dir);
            return typeof manifest?.id === 'string' && enabled(manifest.id) && declaresChannel(manifest);
        })
    );
}

function openclawMissing(context: Context, profile: Profile, check: VersionCheck): Missing | undefined {
    const entry = getReviewedAgent('openclaw');
    if (!findExecutable('openclaw', context.pathValue, context.probe)) {
        return {
            hint: 'OpenClaw was not found on this computer.',
            action: {
                kind: 'install',
                label: 'Install OpenClaw',
                instructions: 'Install OpenClaw from its official release, then return to this card.',
                requiresConfirmation: true,
            },
        };
    }
    if (check.missing) return check.missing;
    if (!context.probe.isFile(path.join(profile.dir, 'openclaw.json')) ||
        (profile.id === 'default' && context.probe.isFile(path.join(managedAgentsDir(context.homeDir), 'openclaw', 'setup-pending')))) {
        return {
            hint: 'OpenClaw has not been set up in this profile.',
            action: {
                kind: 'sign_in',
                label: 'Finish OpenClaw setup',
                instructions: 'Finish OpenClaw onboarding on this computer, then return to this card.',
                displayCommand: 'openclaw onboard',
                requiresConfirmation: true,
            },
        };
    }
    if (hasOpenClawChannel(context, profile)) return undefined;
    return {
        hint: 'The OR3 channel is not enabled in this OpenClaw profile.',
        action: {
            ...entry.install!,
            instructions:
                'Until a channel-enabled release is published, install @or3/openclaw from the OR3 source checkout root. Enable the plugin and its OR3 channel, then restart the gateway.',
            displayCommand: 'openclaw plugins install ./packages/openclaw-or3',
        },
    };
}

export function detectLocalAgents(options: DetectLocalAgentsOptions = {}): DetectedAgentCard[] {
    const env = options.env ?? process.env;
    const context: Context = {
        env,
        pathValue: options.pathOverride ?? env.PATH ?? '',
        probe: options.fsProbe ?? nodeFsProbe,
        homeDir: options.homeDir ?? env.HOME ?? os.homedir(),
    };
    const hostName = options.hostName ?? defaultHostName();

    const versionOf = (
        agentKey: keyof typeof REVIEWED_VERSIONS,
        program: string,
        label: string,
        read: (executable: string) => string | undefined,
    ): VersionCheck => {
        const executable = findExecutable(program, context.pathValue, context.probe);
        return executable ? checkVersion(agentKey, label, read(executable)) : {};
    };
    const hermes = versionOf('hermes', 'hermes', 'Hermes', (file) => hermesVersion(file, context));
    const codex = versionOf(
        'codex',
        'codex-acp',
        'The Codex adapter',
        (file) =>
            isManagedCodexLauncher(file, context.homeDir)
                ? managedCodex(context.homeDir, context.probe)?.version
                : ownPackage(file, context.probe, [CODEX_ACP_PACKAGE.name])?.version,
    );
    const openclaw = versionOf(
        'openclaw',
        'openclaw',
        'OpenClaw',
        (file) => ownPackage(file, context.probe, ['openclaw'])?.version,
    );

    const agents: Array<{
        key: ReviewedAgentKey;
        profiles: Profile[];
        version: VersionCheck;
        missing: (profile: Profile) => Missing | undefined;
    }> = [
        {
            key: 'hermes',
            profiles: hermesProfiles(context),
            version: hermes,
            missing: (p) => hermesMissing(context, p, hermes),
        },
        {
            key: 'codex',
            profiles: codexProfiles(context),
            version: codex,
            missing: (p) => codexMissing(context, p, codex),
        },
        {
            key: 'openclaw',
            profiles: openclawProfiles(context),
            version: openclaw,
            missing: (p) => openclawMissing(context, p, openclaw),
        },
    ];
    if (options.includeSimulated !== false) {
        const simulated = { id: 'default', dir: '' };
        agents.push({ key: 'simulated', profiles: [simulated], version: {}, missing: () => undefined });
    }

    return agents.flatMap(({ key, profiles, version, missing }) =>
        profiles.map((profile): DetectedAgentCard => {
            const entry = getReviewedAgent(key);
            const notes = [...entry.capabilityNotes, ...(version.warning ? [version.warning] : [])];
            const problem = missing(profile);
            const agentName = key === 'hermes' ? hermesName(context.probe, profile) : undefined;
            const signIn = entry.signIn && { ...entry.signIn };
            if (key === 'hermes' && signIn && profiles.length > 1) {
                signIn.displayCommand = 'hermes -p ' + profile.id + ' model';
                if (problem?.action.kind === 'sign_in') problem.action = signIn;
            }
            const evaluation = evaluateWorkingDirectory(undefined, undefined, { homeDir: context.homeDir });
            const profileLabel = profile.id === 'default' ? 'Default profile' : profile.id;
            const suffix = profiles.length > 1 ? ` (${profile.id === 'default' ? 'default' : profile.id})` : '';
            return {
                agentKey: key,
                displayName: entry.displayName,
                ...(agentName && { agentName }),
                hostName,
                profileId: profile.id,
                profileLabel,
                protocol: entry.protocol,
                status: problem ? 'missing_prerequisite' : 'ready',
                ...(problem ? { prerequisiteHint: problem.hint, recoveryAction: { ...problem.action } } : {}),
                ...(signIn && { signIn }),
                workingDirectory: createWorkingDirectoryPolicy(evaluation),
                effectiveAccessSummary: entry.accessWarning,
                billingAccountSummary: entry.billingAccountSummary,
                dataDestinationSummary: entry.dataDestinationSummary,
                capabilities: structuredClone(entry.capabilities),
                capabilityNotes: notes,
                connectButtonLabel: `Connect ${entry.displayName}${suffix} on ${hostName}`,
                ...(version.version ? { installedVersion: version.version } : {}),
                ...(version.warning ? { versionWarning: version.warning } : {}),
            };
        }),
    );
}
