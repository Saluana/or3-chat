/**
 * Installing agents. The connector passes these to its API, which owns the confirmation and state.
 * Only the pinned sources in this folder are ever run.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createCodexInstaller, type CodexInstaller } from './codex.ts';
import { createHermesInstaller, type HermesInstaller } from './hermes.ts';
import { createOpenClawInstaller, type OpenClawInstaller } from './openclaw.ts';
import { installContext, type InstallerOptions } from './shared.ts';

export * from './codex.ts';
export * from './hermes.ts';
export * from './openclaw.ts';
export type { InstallerOptions } from './shared.ts';

export interface Installers {
    codex: CodexInstaller;
    hermes: HermesInstaller;
    openclaw: OpenClawInstaller;
    /** Pass to the connector's API. */
    all: readonly [CodexInstaller, HermesInstaller, OpenClawInstaller];
    /** Tidy up after a crash. Call once at startup, after the connector owns its data folder. */
    recover(): Promise<void>;
    /** Remove everything OR3 installed. Agents, sign-ins and the person's files stay. */
    removeAll(): Promise<void>;
}

export function createInstallers(options: InstallerOptions = {}): Installers {
    const codex = createCodexInstaller(options);
    const hermes = createHermesInstaller(options);
    const openclaw = createOpenClawInstaller(options);
    const all = [codex, hermes, openclaw] as const;
    return {
        codex,
        hermes,
        openclaw,
        all,
        async recover() {
            // One broken agent folder must not stop the others, or the connector.
            // OpenClaw's own command can take minutes, so its installer finishes that by itself.
            void openclaw.recover().catch(() => {});
            await Promise.allSettled([codex.recover(), hermes.recover()]);
        },
        async removeAll() {
            const results = await Promise.allSettled(all.map((installer) => installer.remove()));
            const failed = results.find((result) => result.status === 'rejected');
            if (failed) throw failed.reason;
            // OR3's own folders, only once they are empty.
            const { agentsDir } = installContext(options);
            for (const folder of [path.join(agentsDir, 'bin'), agentsDir, path.dirname(agentsDir)]) {
                if (fs.existsSync(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
            }
        },
    };
}
