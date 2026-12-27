/**
 * What macOS is asked for the workspace window: may this server use the agents, unlock, and approve one
 * action. The connector writes every word and the Mac app's shell draws them. A page can start a question
 * but can't answer it, change it or cover the screen with them.
 */
import { CHALLENGE_MS, type ApprovalQuestion, type HostPrompt } from '../../../agent-link/src/contract/index.ts';
import type { HostPrompts } from '../server/host-prompts.ts';

/** This many refusals in a row, and the page has to wait. */
const MAX_REFUSED = 3;
const WAIT_MS = 60_000;
/** Longer than this can't be read in a dialog, so it is answered in the app's own window. */
const MAX_ACTION = 3_000;

/** Characters that could hide or reorder what a person reads. Line breaks and tabs stay. */
const plain = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/gu, '\u{FFFD}').trim();

export class MacQuestions {
    #prompts: HostPrompts;
    #now: () => number;
    #ticks: () => number;
    #busy = false;
    #refused = 0;
    #waitUntil = 0;
    constructor(prompts: HostPrompts, now: () => number, ticks: () => number) {
        this.#prompts = prompts;
        this.#now = now;
        this.#ticks = ticks;
    }
    /** False for no, too late, one already open, or too many refusals. */
    async ask(question: Omit<HostPrompt, 'id' | 'expiresAt'> & { origin: string }, signal?: AbortSignal, lastsMs = CHALLENGE_MS * 2): Promise<boolean> {
        if (this.#busy || !this.#prompts.available || this.#ticks() < this.#waitUntil) return false;
        this.#busy = true;
        try {
            const allowed = await this.#prompts.ask({ ...question, expiresAt: this.#now() + lastsMs }, signal);
            this.#refused = allowed ? 0 : this.#refused + 1;
            if (this.#refused >= MAX_REFUSED) {
                this.#refused = 0;
                this.#waitUntil = this.#ticks() + WAIT_MS;
            }
            return allowed;
        } finally {
            this.#busy = false;
        }
    }
    unlock(origin: string, signal?: AbortSignal) {
        return this.ask({
            kind: 'unlock', title: 'Unlock your agents', message: `unlock your agents for ${new URL(origin).host}`,
            confirm: 'Unlock', cancel: 'Cancel', origin,
        }, signal, CHALLENGE_MS);
    }
    /** Undefined when the action is too long to show whole. */
    approve(origin: string, { agent, action, target, summary, choice }: ApprovalQuestion, signal?: AbortSignal): Promise<boolean> | undefined {
        const parts = [...new Set([summary, action, target].map(plain))].filter(Boolean);
        const message = parts.join('\n\n');
        if (!message || message.length > MAX_ACTION) return undefined;
        return this.ask({
            kind: 'approve', title: `${plain(agent).slice(0, 80)} asks for your approval`, message,
            confirm: plain(choice).slice(0, 40) || 'Allow', cancel: 'Cancel', origin,
        }, signal);
    }
}
