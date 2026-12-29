/** A binding selects a fixed Mac app or its own gateway. No path or URL comes from the client. */
import path from 'node:path';
import { nodeFsProbe } from '../catalog/executables.ts';
import { PROFILE_ID_PATTERN } from '../catalog/reviewed-catalog.ts';
import type { AgentBinding } from '../contracts/index.ts';
import { OPENCLAW_REQUIREMENT } from './openclaw-mac.ts';
import { openSetup } from './openclaw-runtime.ts';
import { createOpenClawInstaller } from './openclaw.ts';
import { runProgram } from './process.ts';
import { childEnv, findOwnProgram, installContext, type InstallerOptions } from './shared.ts';

type Selection = Pick<AgentBinding, 'agentKey' | 'profileId'>;

export function macAppLauncher(options: InstallerOptions, run = runProgram, openBrowser = openSetup) {
    const context = installContext(options);
    const { env, homeDir } = context;
    const dashboards = new Map<AbortController, Promise<unknown>>();
    function native(name: string, requirement: string) {
        const file = [path.join(homeDir, 'Applications'), '/Applications']
            .map(dir => path.join(dir, name + '.app'))
            .find(file => nodeFsProbe.realPath(file) === file && nodeFsProbe.isDirectory(file));
        return file ? { kind: 'app' as const, file, requirement } : undefined;
    }
    function target({ agentKey, profileId }: Selection, linked: boolean) {
        const [profile, agent, extra] = profileId.split('/');
        if (!PROFILE_ID_PATTERN.test(profile) || extra !== undefined ||
            (agent !== undefined && (agentKey !== 'openclaw' || !PROFILE_ID_PATTERN.test(agent)))) return;
        // A native app can't be directed to a named profile.
        if (agentKey === 'codex' && profile === 'default' && !env.CODEX_HOME) {
            const requirement = 'anchor apple generic and identifier "com.openai.codex"';
            const standalone = native('Codex', requirement);
            if (standalone) return standalone;
            // The combined desktop app has the same signed identity. Skip ChatGPT-only installs.
            const combined = native('ChatGPT', requirement);
            if (combined && nodeFsProbe.isFile(path.join(combined.file, 'Contents/Resources/codex-cli/codex-package.json')))
                return combined;
        }
        if (agentKey === 'openclaw') {
            if (env.OPENCLAW_HOME || env.OPENCLAW_STATE_DIR || env.OPENCLAW_CONFIG_PATH) return;
            if (profile === 'default' && options.installOpenClawApp && !env.OPENCLAW_GATEWAY_PORT) {
                const app = native('OpenClaw', OPENCLAW_REQUIREMENT);
                if (app) return app;
            }
            if (findOwnProgram(context, 'openclaw')) return { kind: 'openclaw' as const, profile };
        }
        if (agentKey === 'hermes') {
            if (profile === 'default' && !env.HERMES_HOME) {
                const app = native('Hermes', 'anchor apple generic and (identifier "com.nousresearch.hermes" or identifier "com.nousresearch.hermes.setup")');
                if (app) return app;
            }
            // Only the local user can start a dashboard listener.
            const program = !linked && findOwnProgram(context, 'hermes');
            if (program) return { kind: 'hermes' as const, program, profile };
        }
    }
    return {
        async close() {
            for (const controller of dashboards.keys()) controller.abort();
            await Promise.allSettled(dashboards.values());
        },
        canOpenApp: (binding: Selection, linked: boolean) => !!target(binding, linked),
        async openApp(binding: Selection, signal: AbortSignal, requireCurrent: () => void, linked: boolean) {
            const app = target(binding, linked);
            if (!app) throw new Error('open_app_unavailable');
            requireCurrent();
            if (app.kind === 'openclaw') {
                const gateway = createOpenClawInstaller(options, { profileId: app.profile, openSetup: openBrowser });
                return gateway.openDashboard(signal, requireCurrent);
            }
            const settings = { cwd: homeDir, env: childEnv(context), signal, timeoutMs: 30_000 };
            if (app.kind === 'app') {
                const verified = await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + app.requirement, app.file], settings);
                if (verified.code !== 0) throw new Error('open_app_failed');
                requireCurrent();
                const opened = await run('/usr/bin/open', [app.file], settings);
                if (opened.code !== 0) throw new Error('open_app_failed');
                return;
            }
            if (env.HERMES_HOME && path.isAbsolute(env.HERMES_HOME)) settings.env.HERMES_HOME = env.HERMES_HOME;
            // Hermes opens its own private link. A fresh dashboard stays alive until
            // OR3 quits. A second invocation attaches to it and exits successfully.
            signal.throwIfAborted();
            const controller = new AbortController();
            const cancel = () => controller.abort();
            const timeout = setTimeout(cancel, 15_000);
            signal.addEventListener('abort', cancel, { once: true });
            try {
                await new Promise<void>((resolve, reject) => {
                    const fail = () => reject(new Error('open_app_failed'));
                    controller.signal.addEventListener('abort', fail, { once: true });
                    const child = run(app.program, ['-p', app.profile, 'dashboard', '--skip-build', '--host', '127.0.0.1'], {
                        cwd: homeDir,
                        env: { ...settings.env, PYTHONUNBUFFERED: '1' },
                        signal: controller.signal,
                        onLine(line) {
                            if (/^HERMES_DASHBOARD_READY port=\d+$/.test(line)) resolve();
                        },
                    });
                    dashboards.set(controller, child);
                    void child.then(result => result.code === 0 ? resolve() : fail(), fail)
                        .finally(() => dashboards.delete(controller));
                });
            } finally {
                clearTimeout(timeout);
                signal.removeEventListener('abort', cancel);
            }
        },
    };
}
