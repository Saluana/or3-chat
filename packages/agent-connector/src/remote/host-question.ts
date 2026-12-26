/**
 * The one yes that lets a device in. With the Mac app it is a macOS dialog. Without it, someone at this
 * computer types it in a terminal. No page, and nothing a device sends, can answer either.
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { LINK_OFFER_MS, type HostPrompt } from '../../../agent-link/src/contract/index.ts';
import type { HostPrompts } from '../server/host-prompts.ts';
import type { JournalStore } from '../storage/index.ts';

export interface HostQuestion extends Omit<HostPrompt, 'id'> {
    /** The six digits, when the other device shows them too. */
    code?: string;
}

/** False for no, too late, given up, or replaced by a newer question. */
export async function askOnHost(
    { prompts, store, waiting }: { prompts: HostPrompts; store: JournalStore; waiting?: () => void }, { code, ...question }: HostQuestion, signal: AbortSignal,
): Promise<boolean> {
    if (prompts.available) return prompts.ask(question, signal);
    const id = randomUUID();
    const { title, message, expiresAt = store.now() + LINK_OFFER_MS } = question;
    store.askInTerminal({ id, title, message, code, expiresAt });
    waiting?.();
    try {
        while (!signal.aborted) {
            const open = store.terminalQuestion();
            if (open?.id !== id) return false;
            if (open.answer !== undefined) return open.answer;
            await wait(250);
        }
        return false;
    } finally {
        store.endTerminalQuestion(id);
    }
}

interface Terminal { input: NodeJS.ReadableStream & { isTTY?: boolean }; output: NodeJS.WritableStream }
/** `or3-agent-connector allow`. True when something was allowed. */
export async function allowInTerminal(store: JournalStore, { input, output }: Terminal = { input: process.stdin, output: process.stdout }) {
    const say = (text: string) => void output.write(text + '\n');
    const question = store.terminalQuestion();
    if (!question || question.answer !== undefined) {
        say('Nothing is waiting to be allowed. Choose Link your device in OR3 first.');
        return false;
    }
    if (!input.isTTY) {
        say('Run this yourself, in a terminal window on this computer.');
        return false;
    }
    say(`\n${question.title}\n${question.message}\n`);
    const line = createInterface({ input, output });
    let typed: string;
    try {
        typed = await line.question(question.code
            ? 'Type the six numbers your device shows, or press Return to refuse: ' : 'Type yes to allow, or press Return to refuse: ');
    } finally {
        line.close();
    }
    const allow = question.code ? typed.replace(/\D/g, '') === question.code.replace(/\D/g, '') : typed.trim().toLowerCase() === 'yes';
    if (!store.answerInTerminal(question.id, allow)) {
        say('That took too long. Nothing was allowed.');
        return false;
    }
    say(allow ? 'Allowed.' : question.code && typed.trim() ? 'Those numbers don’t match. Nothing was allowed.' : 'Not allowed.');
    return allow;
}
