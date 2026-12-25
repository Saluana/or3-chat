import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AcpAdapter } from '../../src/adapters/acp/acp-client.ts';
import { buildAcpLaunch } from '../../src/adapters/acp/hermes-codex-profiles.ts';
import { detectLocalAgents } from '../../src/catalog/detector.ts';
import type { DetectedAgentCard } from '../../src/catalog/detector.ts';
import { findExecutable, nodeFsProbe, type FsProbe } from '../../src/catalog/executables.ts';
import { HERMES_SOURCE } from '../../src/install/hermes.ts';
import { CODEX_ACP_PACKAGE, getReviewedAgent } from '../../src/catalog/reviewed-catalog.ts';
import {
    createWorkingDirectoryPolicy,
    evaluateWorkingDirectory,
    getDefaultWorkspaceDir,
    prepareWorkingDirectory,
} from '../../src/catalog/working-directory.ts';

let root: string;
let home: string;
let bin: string;

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'or3-catalog-')));
    home = path.join(root, 'home');
    bin = path.join(root, 'bin');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const write = (file: string, content = '', mode?: number) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, mode ? { mode } : undefined);
};
const program = (name: string) => write(path.join(bin, name), '#!/bin/sh\nexit 0\n', 0o755);
const detect = (env: Record<string, string> = {}) =>
    detectLocalAgents({ env, pathOverride: bin, homeDir: home, hostName: 'Office Mac' });
const card = (cards: DetectedAgentCard[], agentKey: string, profileId = 'default') => {
    const found = cards.find((c) => c.agentKey === agentKey && c.profileId === profileId);
    assert.ok(found, `missing card ${agentKey}:${profileId}`);
    return found;
};
const tree = (directory: string): string[] => fs.readdirSync(directory, { recursive: true }).map(String).sort();

describe('working directory policy', () => {
    it('defaults to the dedicated workspace and never the process directory', () => {
        const result = evaluateWorkingDirectory(undefined, undefined, { homeDir: home });
        assert.equal(result.path, path.join(home, '.or3', 'agent-workspace'));
        assert.equal(result.path, getDefaultWorkspaceDir(home));
        assert.notEqual(result.path, process.cwd());
        assert.equal(result.isDefaultSafeDir, true);
        assert.equal(result.requiresHostConfirmation, false);
        assert.equal(fs.existsSync(result.path), false, 'evaluating must not create anything');
        for (const relative of ['.', 'project', '../x']) {
            assert.throws(() => evaluateWorkingDirectory(relative, undefined, { homeDir: home }), /full folder path/);
        }
    });

    it('requires host confirmation for a project folder', () => {
        const project = path.join(home, 'code', 'shop');
        fs.mkdirSync(project, { recursive: true });
        const result = evaluateWorkingDirectory(project, undefined, { homeDir: home });
        assert.equal(result.requiresHostConfirmation, true);
        assert.equal(result.accessExpanded, true);
        assert.throws(() => createWorkingDirectoryPolicy(result), /Confirm this folder/);
        const policy = createWorkingDirectoryPolicy(result, { hostConfirmed: true, now: 5 });
        assert.equal(policy.confirmedAt, 5);
        assert.equal(prepareWorkingDirectory(policy, { homeDir: home }), project);
        assert.throws(
            () => prepareWorkingDirectory({ ...policy, hostConfirmed: false }, { homeDir: home }),
            /Confirm this folder/,
        );
        assert.throws(
            () =>
                prepareWorkingDirectory(
                    { path: project, isDefaultSafeDir: true, hostConfirmed: false, accessScopeLabel: 'forged' },
                    { homeDir: home },
                ),
            /Confirm this folder/,
        );
    });

    it('treats widening to a parent as expanded access, and narrowing as covered', () => {
        const parent = path.join(home, 'code');
        const child = path.join(parent, 'shop');
        fs.mkdirSync(child, { recursive: true });

        const wider = evaluateWorkingDirectory(parent, child, { homeDir: home });
        assert.equal(wider.accessExpanded, true);
        assert.equal(wider.requiresHostConfirmation, true);
        assert.match(wider.warningCopy, /parent of the folder/);

        const narrower = evaluateWorkingDirectory(child, parent, { homeDir: home });
        assert.equal(narrower.accessExpanded, false);
        assert.equal(narrower.requiresHostConfirmation, false);

        const sibling = evaluateWorkingDirectory(path.join(home, 'other'), child, { homeDir: home });
        assert.equal(sibling.requiresHostConfirmation, true);

        const everything = evaluateWorkingDirectory('~', child, { homeDir: home });
        assert.match(everything.warningCopy, /whole home folder/);
    });

    it('creates only the default folder, privately', () => {
        const policy = createWorkingDirectoryPolicy(evaluateWorkingDirectory(undefined, undefined, { homeDir: home }));
        const prepared = prepareWorkingDirectory(policy, { homeDir: home });
        assert.equal(fs.statSync(prepared).mode & 0o777, 0o700);
        const missing = createWorkingDirectoryPolicy(
            evaluateWorkingDirectory(path.join(home, 'gone'), undefined, { homeDir: home }),
            { hostConfirmed: true },
        );
        assert.throws(() => prepareWorkingDirectory(missing, { homeDir: home }), /no longer exists/);
        assert.equal(fs.existsSync(path.join(home, 'gone')), false);
    });

    it('does not follow a redirected default or confirmed folder', () => {
        const secret = path.join(home, 'secret');
        fs.mkdirSync(secret);
        fs.mkdirSync(path.join(home, '.or3'));
        fs.symlinkSync(secret, path.join(home, '.or3', 'agent-workspace'));
        const redirected = evaluateWorkingDirectory(getDefaultWorkspaceDir(home), undefined, { homeDir: home });
        assert.equal(redirected.isDefaultSafeDir, false);
        assert.equal(redirected.requiresHostConfirmation, true);

        const project = path.join(home, 'project');
        fs.mkdirSync(project);
        const policy = createWorkingDirectoryPolicy(evaluateWorkingDirectory(project, undefined, { homeDir: home }), {
            hostConfirmed: true,
        });
        fs.rmdirSync(project);
        fs.symlinkSync(secret, project);
        assert.throws(() => prepareWorkingDirectory(policy, { homeDir: home }), /points somewhere else/);
    });
});

describe('local agent detector', () => {
    it('offers one recovery action per missing prerequisite and writes nothing', () => {
        const before = tree(root);
        const cards = detect();
        assert.deepEqual(tree(root), before);
        for (const agentKey of ['hermes', 'codex', 'openclaw']) {
            const found = card(cards, agentKey);
            assert.equal(found.status, 'missing_prerequisite');
            assert.ok(found.prerequisiteHint);
            assert.ok(found.recoveryAction?.instructions);
            assert.equal(found.recoveryAction?.requiresConfirmation, true);
        }
        assert.equal(card(cards, 'simulated').status, 'ready');
        assert.match(card(cards, 'codex').recoveryAction!.displayCommand!, new RegExp(CODEX_ACP_PACKAGE.version));
    });

    it('moves to sign-in once the program exists', () => {
        program('hermes');
        program('codex-acp');
        const cards = detect();
        assert.equal(card(cards, 'hermes').recoveryAction?.kind, 'sign_in');
        assert.equal(card(cards, 'codex').recoveryAction?.kind, 'sign_in');
        assert.equal(card(cards, 'codex').recoveryAction?.displayCommand, 'codex login');
        // Keys in the connector's environment never reach Codex, so they do not sign it in.
        assert.equal(card(detect({ OPENAI_API_KEY: 'x', CODEX_API_KEY: 'y' }), 'codex').status, 'missing_prerequisite');
    });

    it('offers a labelled action per profile with honest capabilities', () => {
        program('hermes');
        program('codex-acp');
        program('openclaw');
        write(path.join(home, '.hermes', 'auth.json'), '{}');
        write(path.join(home, '.hermes', 'profiles', 'work', 'config.yaml'), '');
        write(path.join(home, '.codex', 'auth.json'), '{}');
        write(path.join(home, '.codex-client', 'config.toml'), '');
        write(path.join(home, '.codex-junk', 'notes.txt'), '');
        write(path.join(home, '.openclaw', 'openclaw.json'), JSON.stringify({ plugins: { entries: { or3: {} } } }));
        write(
            path.join(home, '.openclaw', 'extensions', 'or3', 'openclaw.plugin.json'),
            JSON.stringify({ id: 'or3', channels: ['or3'] }),
        );
        write(path.join(home, '.openclaw-lab', 'openclaw.json'), '{}');

        const before = tree(root);
        const cards = detect();
        assert.deepEqual(tree(root), before);

        assert.equal(card(cards, 'hermes').connectButtonLabel, 'Connect Hermes (default) on Office Mac');
        assert.equal(card(cards, 'hermes', 'work').connectButtonLabel, 'Connect Hermes (work) on Office Mac');
        assert.equal(card(cards, 'hermes', 'work').signIn?.displayCommand, 'hermes -p work model');
        assert.equal(card(cards, 'codex', 'client').status, 'missing_prerequisite');
        assert.equal(cards.filter((c) => c.agentKey === 'codex').length, 2);
        assert.equal(card(cards, 'openclaw').status, 'ready');
        assert.equal(card(cards, 'openclaw').protocol, 'channel');
        assert.equal(card(cards, 'openclaw', 'lab').recoveryAction?.kind, 'enable_plugin');

        const hermes = card(cards, 'hermes');
        assert.equal(hermes.status, 'ready');
        assert.equal(hermes.capabilities.scheduling, false);
        assert.equal(hermes.capabilities.proactiveMessages, false);
        assert.ok(hermes.capabilityNotes.some((note) => /cronjob/.test(note)));
        assert.equal(hermes.billingAccountSummary, 'Managed by your agent · Hermes configured provider');
        assert.match(card(cards, 'codex').effectiveAccessSummary, /inherits its own workspace permissions/);
        assert.equal(hermes.workingDirectory.path, getDefaultWorkspaceDir(home));
    });

    it('reads only a small, plain Hermes profile name from the profile itself', () => {
        const file = path.join(home, '.hermes', 'profiles', 'work', 'profile.yaml');
        const name = () => card(detect(), 'hermes', 'work').agentName;
        write(file, "description: notes\ndisplay_name: 'Sam''s assistant'\n");
        assert.equal(name(), "Sam's assistant");
        write(file, 'display_name: Studio # owner label');
        assert.equal(name(), 'Studio');
        write(file, 'display_name: "R\\u00e9sum\\u00e9"');
        assert.equal(name(), 'Résumé');
        for (const text of ['  display_name: nested', 'display_name: !tag unsafe', 'display_name: "a\\nb"',
            'display_name: "a\\u202eb"', 'display_name: first\ndisplay_name: second', 'display_name: ' + 'x'.repeat(81),
            'display_name: Too large\n' + 'x'.repeat(16384)]) {
            write(file, text);
            assert.equal(name(), undefined);
        }
        fs.unlinkSync(file);
        write(path.join(home, 'elsewhere'), 'display_name: Outside');
        fs.symlinkSync(path.join(home, 'elsewhere'), file);
        assert.equal(name(), undefined);
    });

    it('uses one plain button when there is one profile', () => {
        program('hermes');
        write(path.join(home, '.hermes', '.env'), '');
        assert.equal(card(detect(), 'hermes').connectButtonLabel, 'Connect Hermes on Office Mac');
    });

    /** An executable on PATH that resolves into a package with a manifest. */
    const installPackage = (program: string, name: string, version: string) => {
        const directory = path.join(root, 'lib', name.replace('/', '__'), version);
        write(path.join(directory, 'package.json'), JSON.stringify({ name, version }));
        write(path.join(directory, 'bin', `${program}.js`), '#!/bin/sh\n', 0o755);
        fs.rmSync(path.join(bin, program), { force: true });
        fs.symlinkSync(path.join(directory, 'bin', `${program}.js`), path.join(bin, program));
    };

    it('asks to replace the deprecated Codex adapter and checks its version', () => {
        write(path.join(home, '.codex', 'auth.json'), '{}');
        const codex = (name: string, version: string) => {
            installPackage('codex-acp', name, version);
            return card(detect(), 'codex');
        };

        assert.equal(codex('@zed-industries/codex-acp', '0.16.0').recoveryAction?.kind, 'update');
        for (const version of ['0.0.1', '3.0.0']) {
            const blocked = codex(CODEX_ACP_PACKAGE.name, version);
            assert.equal(blocked.status, 'missing_prerequisite', version);
            assert.equal(blocked.recoveryAction?.kind, 'update');
            assert.match(blocked.prerequisiteHint!, /not supported/);
        }
        const newer = codex(CODEX_ACP_PACKAGE.name, '2.18.0');
        assert.equal(newer.status, 'ready');
        assert.match(newer.versionWarning!, /newer than/);
        assert.ok(newer.capabilityNotes.includes(newer.versionWarning!));
        const reviewed = codex(CODEX_ACP_PACKAGE.name, CODEX_ACP_PACKAGE.version);
        assert.deepEqual([reviewed.status, reviewed.versionWarning], ['ready', undefined]);
    });

    it('checks the Hermes version of the install its launcher runs', () => {
        const checkout = path.join(home, '.hermes', 'hermes-agent');
        write(path.join(home, '.hermes', '.env'), '');
        write(path.join(bin, 'hermes'), `#!/bin/sh\nexec "${checkout}/venv/bin/python" "${checkout}/hermes" "$@"\n`, 0o755);
        const hermes = (version: string) => {
            write(path.join(checkout, 'hermes_cli', '__init__.py'), `__version__ = "${version}"\n`);
            return card(detect(), 'hermes');
        };
        assert.deepEqual([hermes('0.19.1').status, hermes('0.19.1').installedVersion], ['ready', '0.19.1']);
        assert.equal(hermes('0.12.0').status, 'missing_prerequisite');
        assert.equal(hermes('0.12.0').recoveryAction?.kind, 'update');
        // What OR3 installs itself never comes with a warning.
        assert.equal(hermes(HERMES_SOURCE.version).versionWarning, undefined);
        assert.match(hermes('1.2.0').versionWarning!, /newer than/);
    });

    it('reads Hermes v1.0.8+1629.g7c12506 through the two-step launcher without a warning', () => {
        // Layout of `Hermes Agent v1.0.8+1629.g7c12506 (2026.9.24)`: no literal `__version__`.
        const checkout = path.join(home, '.hermes', 'hermes-agent');
        const inner = path.join(checkout, '.hermes', 'bin', 'hermes');
        write(path.join(home, '.hermes', '.env'), '');
        bin = path.join(home, '.local', 'bin');
        write(path.join(bin, 'hermes'), `#!/bin/sh\nexec ${inner} "$@"\n`, 0o755);
        write(inner, `#!/bin/sh\nexec /opt/python3 -I -c 'import sys' "$@"\n`, 0o755);
        write(path.join(checkout, 'hermes_cli', '__init__.py'), '__release_date__ = "2026.9.24"\n__version__: str\n');
        write(path.join(checkout, 'pyproject.toml'), '[project]\nversion = "1.0.6"\n');
        write(
            path.join(checkout, 'install-stamp.json'),
            JSON.stringify({ baseVersion: '1.0.8', displayVersion: '1.0.8+1629.g7c12506' }),
        );
        const found = card(detect(), 'hermes');
        assert.deepEqual([found.status, found.installedVersion, found.versionWarning], ['ready', '1.0.8', undefined]);
    });

    it('never reads an out-of-install Hermes target, even through launcher or metadata symlinks', () => {
        const outside = path.join(home, '.hermes-other');
        const target = path.join(outside, 'bin', 'hermes');
        const checkout = path.join(home, '.hermes');
        const link = path.join(checkout, 'bin', 'hermes');
        const source = path.join(checkout, 'hermes_cli', '__init__.py');
        const stamp = path.join(checkout, 'install-stamp.json');
        write(target, '#!/bin/sh\n', 0o755);
        write(path.join(outside, 'hermes_cli', '__init__.py'), '__version__ = "0.1.0"');
        write(path.join(outside, 'install-stamp.json'), '{"baseVersion":"0.1.0"}');
        write(path.join(checkout, '.env'));
        fs.mkdirSync(path.dirname(link));
        fs.symlinkSync(target, link);
        const reads: string[] = [];
        const inspect = (command: string) => {
            reads.length = 0;
            write(path.join(bin, 'hermes'), `#!/bin/sh\nexec ${command} "$@"\n`, 0o755);
            const fsProbe: FsProbe = {
                ...nodeFsProbe,
                readTextFile(file, options) {
                    reads.push(fs.realpathSync.native(file));
                    return nodeFsProbe.readTextFile(file, options);
                },
            };
            const found = card(detectLocalAgents({ env: {}, pathOverride: bin, homeDir: home, fsProbe }), 'hermes');
            assert.equal(found.installedVersion, undefined);
            assert.match(found.versionWarning!, /could not be read/);
            assert.ok(reads.every((file) => !file.startsWith(outside + path.sep)), reads.join(', '));
        };
        inspect(target);
        inspect(link);
        inspect(`/opt/python "${outside}/hermes"`);
        fs.unlinkSync(link);
        write(link, '#!/bin/sh\n', 0o755);
        fs.mkdirSync(path.dirname(source));
        fs.symlinkSync(path.join(outside, 'hermes_cli', '__init__.py'), source);
        inspect(link);
        fs.unlinkSync(source);
        write(source, '__version__: str');
        fs.symlinkSync(path.join(outside, 'install-stamp.json'), stamp);
        inspect(link);
        assert.deepEqual(reads, [path.join(bin, 'hermes'), link, source]);
    });

    it('skips FIFOs, directories and oversized Hermes files', () => {
        const checkout = path.join(home, '.hermes');
        const inner = path.join(checkout, 'bin', 'hermes');
        const source = path.join(checkout, 'hermes_cli', '__init__.py');
        const stamp = path.join(checkout, 'install-stamp.json');
        write(path.join(bin, 'hermes'), `#!/bin/sh\nexec ${inner} "$@"\n`, 0o755);
        fs.mkdirSync(path.dirname(inner), { recursive: true });
        execFileSync('mkfifo', [inner]);
        write(source, '__version__ = "1.0.8"');
        assert.equal(card(detect(), 'hermes').installedVersion, undefined);
        fs.unlinkSync(inner);
        write(inner, '#!/bin/sh\n', 0o755);
        execFileSync('mkfifo', [stamp]);
        assert.equal(card(detect(), 'hermes').installedVersion, '1.0.8');
        fs.unlinkSync(stamp);
        fs.mkdirSync(stamp);
        assert.equal(card(detect(), 'hermes').installedVersion, '1.0.8');
        write(source, '__version__ = "1.0.8"\n' + ' '.repeat(1024 * 1024));
        assert.equal(card(detect(), 'hermes').installedVersion, undefined);
    });

    it('checks OpenClaw prerelease precedence and the exclusive upper bound', () => {
        write(path.join(home, '.openclaw', 'openclaw.json'), JSON.stringify({ plugins: { entries: { or3: {} } } }));
        write(
            path.join(home, '.openclaw', 'extensions', 'or3', 'openclaw.plugin.json'),
            JSON.stringify({ id: 'or3', channels: ['or3'] }),
        );
        for (const version of ['2026.7.1-1', '2026.7.1-1.9+build', '2027.0.0']) {
            installPackage('openclaw', 'openclaw', version);
            const found = card(detect(), 'openclaw');
            assert.equal(found.status, 'missing_prerequisite', version);
            assert.equal(found.recoveryAction?.kind, 'update');
        }
        for (const version of ['2026.7.1-2', '2026.7.1-10', '2026.7.1-2.rc+build', '2026.7.1', '2026.12.18']) {
            installPackage('openclaw', 'openclaw', version);
            const found = card(detect(), 'openclaw');
            assert.deepEqual([found.status, found.installedVersion, found.versionWarning], ['ready', version, undefined]);
        }
    });

    it('says so when a version cannot be read', () => {
        program('hermes');
        write(path.join(home, '.hermes', '.env'), '');
        const found = card(detect(), 'hermes');
        assert.equal(found.status, 'ready');
        assert.match(found.versionWarning!, /could not be read/);
    });

    it('checks the OpenClaw version and finds the OR3 channel however the plugin was installed', () => {
        installPackage('openclaw', 'openclaw', '2026.7.1-2');
        const profile = path.join(home, '.openclaw');
        const config = (plugins: object) => write(path.join(profile, 'openclaw.json'), JSON.stringify({ plugins }));
        const manifest = (directory: string, channels?: string[]) =>
            write(path.join(directory, 'openclaw.plugin.json'), JSON.stringify({ id: 'or3-runs', channels }));
        const installed = path.join(profile, 'npm', 'projects', 'or3-1', 'node_modules', '@or3', 'openclaw');
        const openclaw = () => card(detect(), 'openclaw');

        config({ entries: { 'or3-runs': { enabled: true } } });
        manifest(installed);
        assert.equal(openclaw().recoveryAction?.kind, 'enable_plugin', 'a plugin without the channel is not enough');
        manifest(installed, ['or3']);
        assert.equal(openclaw().status, 'ready');
        config({ entries: { 'or3-runs': { enabled: false } } });
        assert.equal(openclaw().status, 'missing_prerequisite');
        config({ entries: { 'or3-runs': {} }, allow: ['other'] });
        assert.equal(openclaw().status, 'missing_prerequisite');

        fs.rmSync(path.join(profile, 'npm'), { recursive: true });
        const linked = path.join(root, 'linked-plugin');
        manifest(linked, ['or3']);
        config({ entries: { 'or3-runs': {} }, load: { paths: [linked] } });
        assert.equal(openclaw().status, 'ready');

        installPackage('openclaw', 'openclaw', '2027.1.1');
        assert.equal(openclaw().status, 'missing_prerequisite');
        assert.equal(openclaw().recoveryAction?.kind, 'update');
    });
});

describe('unreviewed commands are refused', () => {
    it('ignores relative and project-local PATH entries', () => {
        const projectBin = path.join(root, 'app', 'node_modules', '.bin');
        write(path.join(projectBin, 'hermes'), '#!/bin/sh\n', 0o755);
        assert.equal(findExecutable('hermes', [projectBin, '.', ''].join(path.delimiter)), undefined);
    });

    it('only knows catalog agents and fixed launches', async () => {
        for (const name of ['bash', '__proto__', 'constructor', '/bin/sh']) {
            assert.throws(() => getReviewedAgent(name), /reviewed catalog/);
            assert.throws(() => new AcpAdapter({ agentKey: name }), /reviewed catalog/);
        }
        assert.throws(() => new AcpAdapter({ agentKey: 'openclaw' }), /does not connect through ACP/);
        assert.throws(() => {
            (getReviewedAgent('hermes').launch as { command: string }).command = 'sh';
        }, TypeError);

        const adapter = new AcpAdapter({ agentKey: 'hermes', env: {}, pathOverride: bin, homeDir: home });
        const workingDirectory = createWorkingDirectoryPolicy(
            evaluateWorkingDirectory(undefined, undefined, { homeDir: home }),
        );
        await assert.rejects(
            adapter.connect({ hostName: 'h', workingDirectory, command: '/bin/sh' } as never),
            /cannot choose what program runs/,
        );
        for (const profileId of ['--accept-hooks', '../x', 'a b', '']) {
            await assert.rejects(adapter.connect({ hostName: 'h', workingDirectory, profileId }), /profile name/);
        }
        await assert.rejects(adapter.connect({ hostName: 'h', workingDirectory }), { code: 'missing_executable' });
    });

    it('drops inherited variables that would loosen approvals or swap programs', () => {
        const plan = buildAcpLaunch('codex', {
            pathValue: bin,
            homeDir: home,
            env: {
                CODEX_PATH: '/tmp/evil',
                CODEX_CONFIG: '{}',
                NODE_OPTIONS: '--require /tmp/evil',
                INITIAL_AGENT_MODE: 'agent-full-access',
                HERMES_YOLO_MODE: '1',
                OR3_CONNECTOR_SECRET: 's',
                LANG: 'C',
            },
        });
        assert.deepEqual(Object.keys(plan.env).sort(), ['CODEX_CONFIG', 'HOME', 'INITIAL_AGENT_MODE', 'LANG', 'PATH']);
        assert.deepEqual(JSON.parse(plan.env.CODEX_CONFIG!), { 'tools.update_plan.enabled': true });
        assert.equal(plan.env.INITIAL_AGENT_MODE, 'read-only');
        assert.equal(plan.command, 'codex-acp');
        assert.deepEqual(plan.args, []);
        const hermes = buildAcpLaunch('hermes', { pathValue: bin, env: {}, profileId: 'default' });
        assert.deepEqual(hermes.args, ['-p', 'default', 'acp']);
    });
});
