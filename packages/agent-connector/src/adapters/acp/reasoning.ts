/** Streams an agent's thinking, redacted and bounded. */

import type { createRedactor } from './redact.ts';

const MAX_REASONING = 64_000;
/** Kept back until more arrives, so a secret split across chunks is seen whole. */
const HOLD = 64;

export class ReasoningStream {
    private readonly redact: ReturnType<typeof createRedactor>;
    private readonly emit: (delta: string) => void;
    private pending = '';
    private length = 0;
    private full = false;
    private messageId?: string;
    /** Start a new paragraph before the next text. */
    private gap = false;

    constructor(redact: ReturnType<typeof createRedactor>, emit: (delta: string) => void) {
        this.redact = redact;
        this.emit = emit;
    }

    push(text: string, messageId?: string): void {
        if (!text || this.full) return;
        if (messageId && this.messageId && messageId !== this.messageId) this.flush();
        this.messageId = messageId ?? this.messageId;
        if (this.gap && !text.startsWith('\n\n')) this.pending += '\n\n';
        this.gap = false;
        const room = MAX_REASONING - this.length;
        this.pending += text.slice(0, room);
        this.length += Math.min(text.length, room);
        if (text.length >= room) {
            this.full = true;
            this.flush();
            this.emit('\n\n[The rest of the thinking is not shown.]');
            return;
        }
        // Cut after white space, or between characters of scripts that do not use it.
        const cut = /^[\s\S]*(?:\s|[^\x00-\x7f\ud800-\udbff])/.exec(this.pending.slice(0, -HOLD))?.[0].length;
        if (!cut) return;
        const head = this.redact(this.pending.slice(0, cut));
        const tail = this.pending.slice(cut);
        // A secret reaches across the cut: keep both sides together.
        if (head + this.redact(tail) !== this.redact(this.pending)) return;
        this.pending = tail;
        this.emit(head);
    }

    /** The agent moved on, so nothing more joins the text held back. */
    flush(): void {
        const text = this.redact(this.pending);
        this.pending = '';
        if (text) this.emit(text);
        this.gap ||= this.length > 0;
    }
}
