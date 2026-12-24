/** Runs the agent installers one step at a time: look, ask, install. */
import {
    InstallError, isInstallPlan, isInstallState, LinkError,
    type AgentInstaller, type InstallPlan, type InstallState,
} from '../../../agent-link/src/contract/index.ts';
import type { HostPrompts } from './host-prompts.ts';

interface Run { state: InstallState; stop: AbortController; done: Promise<void>; active: boolean }

const megabytes = (bytes: number) => Math.max(1, Math.round(bytes / 1_000_000)).toLocaleString('en-US') + ' MB';
function describe({ what, from, downloadBytes, diskBytes, note }: InstallPlan) {
    return [
        `${what}, from ${from}.`,
        downloadBytes === undefined ? '' : `Download: ${megabytes(downloadBytes)}.`,
        diskBytes === undefined ? '' : `Space used: ${megabytes(diskBytes)}.`,
        note ?? '',
    ].filter(Boolean).join(' ');
}

export class AgentInstalls {
    #installers: Map<string, AgentInstaller>;
    #runs = new Map<string, Run>();
    #prompts: HostPrompts;
    #changed: () => void;
    constructor(installers: readonly AgentInstaller[], prompts: HostPrompts, changed: () => void) {
        this.#installers = new Map(installers.map((installer) => [installer.agentKey, installer]));
        this.#prompts = prompts;
        this.#changed = changed;
    }
    list() {
        return [...this.#runs.values()].map(({ state }) => state);
    }
    /** Answers at once. Progress follows as `changed` events. */
    start(agentKey: string): InstallState {
        const installer = this.#installers.get(agentKey);
        if (!installer) throw new LinkError('unknown_action');
        this.#prompts.requireAvailable();
        const running = this.#runs.get(agentKey);
        if (running?.active) return running.state;
        const run: Run = {
            state: { agentKey, phase: 'checking', sentence: 'Checking what is already here.', canCancel: true },
            stop: new AbortController(),
            active: true,
            done: Promise.resolve(),
        };
        this.#runs.set(agentKey, run);
        run.done = this.run(installer, run).finally(() => {
            run.active = false;
            this.#changed();
        });
        this.#changed();
        return run.state;
    }
    private async run(installer: AgentInstaller, run: Run) {
        const { agentKey } = installer;
        const { signal } = run.stop;
        const report = (next: Omit<InstallState, 'agentKey' | 'canCancel'> & { canCancel?: boolean }) => {
            const state: InstallState = { canCancel: true, ...next, agentKey };
            if (!isInstallState(state)) throw new InstallError('This didn’t finish. Try again.');
            run.state = state;
            this.#changed();
        };
        try {
            const plan = await installer.plan(signal);
            if (plan) {
                if (!isInstallPlan(plan) || plan.agentKey !== agentKey) throw new InstallError('This didn’t finish. Try again.');
                const allowed = await this.#prompts.ask({
                    kind: 'install', title: `Install ${plan.what}?`, message: describe(plan), confirm: 'Install', cancel: 'Cancel',
                }, signal);
                if (!allowed) return void this.#runs.delete(agentKey);
                await installer.install(plan, report, signal);
            }
            if (signal.aborted) return void this.#runs.delete(agentKey);
            if (!['ready', 'needs_sign_in'].includes(run.state.phase)) report({ phase: 'ready', sentence: 'Ready.', canCancel: false });
        } catch (error) {
            if (signal.aborted) return void this.#runs.delete(agentKey);
            run.state = {
                agentKey, phase: 'failed', canCancel: false,
                sentence: error instanceof InstallError && error.message.length <= 300 && error.message
                    ? error.message : 'This didn’t finish. Try again.',
            };
        }
    }
    /** Resolves when nothing is running any more. Also clears a finished or failed line. */
    async cancel(agentKey: string) {
        const run = this.#runs.get(agentKey);
        if (!run) return;
        run.stop.abort();
        await run.done;
        if (this.#runs.get(agentKey) === run) this.#runs.delete(agentKey);
        this.#changed();
    }
    async close() {
        for (const { stop } of this.#runs.values()) stop.abort();
        await Promise.all([...this.#runs.values()].map(({ done }) => done));
    }
}
