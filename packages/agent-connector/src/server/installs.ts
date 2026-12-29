/** Runs the agent installers one step at a time: look, ask, install. */
import {
    InstallError, isInstallPlan, isInstallState, LinkError,
    type AgentInstaller, type InstallPlan, type InstallReport, type InstallState,
} from '../../../agent-link/src/contract/index.ts';
import type { HostPrompts } from './host-prompts.ts';

/** Some agents are signed in by the code that installed them. */
type Installer = AgentInstaller & {
    signIn?(report: (report: InstallReport) => void, signal: AbortSignal, profileId: string): Promise<void>;
};
type Report = (report: InstallReport & { canCancel?: boolean }) => void;
interface Run { state: InstallState; stop: AbortController; done: Promise<void>; active: boolean }

/** "90 MB", "4 GB", "1.5 GB" */
const size = (bytes: number) => bytes >= 999_500_000
    ? Number((bytes / 1e9).toFixed(1)).toLocaleString('en-US') + ' GB' : Math.max(1, Math.round(bytes / 1e6)) + ' MB';
function describe({ from, downloadBytes, diskBytes, note }: InstallPlan) {
    return [
        `From ${from}.`,
        downloadBytes === undefined ? '' : `Download: ${size(downloadBytes)}.`,
        diskBytes === undefined ? '' : `Space used: ${size(diskBytes)}.`,
        note ?? '',
    ].filter(Boolean).join(' ');
}

export class AgentInstalls {
    #installers: Map<string, Installer>;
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
        return this.begin(installer, { phase: 'checking', sentence: 'Checking what is already here.' }, (run, report) =>
            this.install(installer, run.stop.signal, report)).state;
    }
    signsIn(agentKey: string) {
        return !!this.#installers.get(agentKey)?.signIn;
    }
    /** Shows its progress like an install does. Rejects when it didn't finish. */
    async signIn(agentKey: string, profileId: string, signal: AbortSignal) {
        const installer = this.#installers.get(agentKey);
        if (!installer?.signIn || this.#runs.get(agentKey)?.active) throw Error('sign_in_failed');
        const run = this.begin(installer, { phase: 'needs_sign_in', sentence: 'Continue in your browser to sign in.' }, async (run, report) => {
            await installer.signIn!(report, run.stop.signal, profileId);
            if (run.state.phase !== 'ready') report({ phase: 'ready', sentence: 'Ready.' });
            return true;
        });
        const give = () => run.stop.abort();
        signal.addEventListener('abort', give, { once: true });
        if (signal.aborted) give();
        await run.done;
        signal.removeEventListener('abort', give);
        if (run.state.phase !== 'ready' || run.stop.signal.aborted) throw Error('sign_in_failed');
    }
    private begin(installer: Installer, first: InstallReport, work: (run: Run, report: Report) => Promise<boolean>) {
        const { agentKey } = installer;
        const run: Run = {
            state: { ...first, agentKey, canCancel: true }, stop: new AbortController(), active: true, done: Promise.resolve(),
        };
        this.#runs.set(agentKey, run);
        run.done = this.run(agentKey, run, work).finally(() => {
            run.active = false;
            this.#changed();
        });
        this.#changed();
        return run;
    }
    /** False when the person said no. */
    private async install(installer: Installer, signal: AbortSignal, report: Report) {
        const plan = await installer.plan(signal);
        if (!plan) return true;
        if (!isInstallPlan(plan) || plan.agentKey !== installer.agentKey) throw new InstallError('This didn’t finish. Try again.');
        const resume = plan.kind === 'hand_over' && plan.agentKey === 'openclaw';
        const action = plan.kind === 'update' ? 'Update' : 'Install';
        const allowed = await this.#prompts.ask({
            kind: 'install',
            title: resume ? 'Continue OpenClaw setup?' : `${action} ${plan.what}?`,
            message: resume ? `${plan.what}. ${describe(plan)}` : describe(plan),
            confirm: resume ? 'Continue' : action,
            cancel: 'Cancel',
        }, signal);
        if (allowed) await installer.install(plan, report, signal);
        return allowed;
    }
    private async run(agentKey: string, run: Run, work: (run: Run, report: Report) => Promise<boolean>) {
        const { signal } = run.stop;
        const report: Report = (next) => {
            const state: InstallState = { canCancel: true, ...next, agentKey };
            if (!isInstallState(state)) throw new InstallError('This didn’t finish. Try again.');
            run.state = state;
            this.#changed();
        };
        try {
            const wanted = await work(run, report);
            if (!wanted || signal.aborted) return void this.#runs.delete(agentKey);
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
