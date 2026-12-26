/**
 * Questions only a dialog drawn by the Mac app itself can answer. A page can start one of these steps,
 * but it has no way to say yes, so a hacked page can't install anything or let a device in.
 */
import { randomUUID } from 'node:crypto';
import { LinkError, type HostPrompt } from '../../../agent-link/src/contract/index.ts';

export class HostPrompts {
    #open = new Map<string, { prompt: HostPrompt; settle: (allowed: boolean) => void }>();
    #shells = 0;
    #changed: () => void;
    constructor(changed: () => void) {
        this.#changed = changed;
    }
    /** Someone is there to show the dialog. */
    get available() {
        return this.#shells > 0;
    }
    requireAvailable() {
        if (!this.available) throw new LinkError('mac_app_required');
    }
    /** Called while the Mac app is listening. When it goes away, every open question is a no. */
    attach() {
        let attached = true;
        this.#shells++;
        return () => {
            if (!attached) return;
            attached = false;
            if (!--this.#shells) this.refuseAll();
        };
    }
    list() {
        return [...this.#open.values()].map(({ prompt }) => prompt);
    }
    /** True only when the person said yes in time. */
    async ask(question: Omit<HostPrompt, 'id'>, signal?: AbortSignal): Promise<boolean> {
        this.requireAvailable();
        if (signal?.aborted) return false;
        const prompt = { ...question, id: randomUUID() };
        const refuse = () => void this.answer(prompt.id, false);
        const answered = new Promise<boolean>((settle) => this.#open.set(prompt.id, { prompt, settle }));
        signal?.addEventListener('abort', refuse, { once: true });
        const timer = prompt.expiresAt === undefined ? undefined : setTimeout(refuse, Math.max(0, prompt.expiresAt - Date.now()));
        timer?.unref();
        this.#changed();
        try {
            return await answered;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', refuse);
        }
    }
    /** False when the question is already gone. */
    answer(id: string, allow: boolean) {
        const entry = this.#open.get(id);
        if (!entry) return false;
        this.#open.delete(id);
        entry.settle(allow);
        this.#changed();
        return true;
    }
    private refuseAll() {
        for (const id of [...this.#open.keys()]) this.answer(id, false);
    }
    close() {
        this.refuseAll();
        this.#shells = 0;
    }
}
