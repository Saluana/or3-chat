/** A list one side adds to and the other reads as an async loop. For one reader. */
export class AsyncQueue<T> implements AsyncIterable<T> {
    #items: T[] = [];
    #ended = false;
    #wake?: () => void;
    #room: (() => void)[] = [];
    #limit: number;
    /** Above `limit` waiting items, `room` waits. */
    constructor(limit = Infinity) {
        this.#limit = limit;
    }
    get size() {
        return this.#items.length;
    }
    get ended() {
        return this.#ended;
    }
    push(item: T) {
        if (this.#ended) return;
        this.#items.push(item);
        this.#wake?.();
    }
    /** Resolves when the reader has caught up enough, or stopped. */
    async room() {
        while (!this.#ended && this.#items.length >= this.#limit) await new Promise<void>((resolve) => this.#room.push(resolve));
    }
    /** What was already added is still read, unless `discard` is set. */
    end(discard = false) {
        this.#ended = true;
        if (discard) this.#items = [];
        this.#wake?.();
        this.#release();
    }
    #release() {
        for (const resolve of this.#room.splice(0)) resolve();
    }
    async *[Symbol.asyncIterator]() {
        try {
            for (;;) {
                if (this.#items.length) {
                    const item = this.#items.shift()!;
                    if (this.#items.length < this.#limit) this.#release();
                    yield item;
                } else if (this.#ended) return;
                else await new Promise<void>((resolve) => (this.#wake = resolve));
            }
        } finally {
            this.end(true);
        }
    }
}
