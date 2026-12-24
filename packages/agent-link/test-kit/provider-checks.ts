/**
 * What "supported" means for a connection provider. A provider that passes these can be used.
 *
 * The host end runs `serveProviderChecks` and the device end runs `runProviderChecks`. They talk only
 * through the provider, so the host can be a Node process and the device a page in a real browser.
 */
import { MAX_MESSAGE_BYTES, isRoute, type DeviceProvider, type HostProvider, type MessagePipe, type PipeEnd, type Route } from '../src/contract/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const say = (value: unknown) => encoder.encode(JSON.stringify(value));
const hear = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as Command;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Command =
    | { do: 'echo'; name?: string }
    | { do: 'send'; count: number; bytes: number }
    /** Send one message and close at once. */
    | { do: 'close' }
    /** Read nothing for this long, then say how many messages came. */
    | { do: 'hold'; ms: number; count: number }
    /** How did the pipe that was given this name end? */
    | { do: 'ended'; name: string };

/** A message whose content depends on its number, so a lost, repeated, changed or swapped one shows. */
function numbered(index: number, bytes: number) {
    const message = new Uint8Array(bytes);
    for (let at = 0; at < bytes; at++) message[at] = (index * 31 + at * 7) & 0xff;
    new DataView(message.buffer).setUint32(0, index);
    return message;
}
function same(a: Uint8Array | undefined, b: Uint8Array) {
    return !!a && a.length === b.length && a.every((byte, index) => byte === b[index]);
}
function check(condition: unknown, problem: string): asserts condition {
    if (!condition) throw new Error(problem);
}
async function within<T>(work: Promise<T>, problem: string, ms = 20_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([work, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(problem)), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}
async function rejects(work: Promise<unknown>, problem: string, ms?: number) {
    const settled = await within(work.then(() => false, () => true), problem + ' (nothing happened)', ms);
    check(settled, problem);
}

/** Answers the checks until `stop`. Call it on the host end. */
export async function serveProviderChecks(provider: HostProvider) {
    const running = await provider.start();
    const ends = new Map<string, Promise<PipeEnd>>();
    void (async () => {
        for await (const pipe of running.pipes) void serve(pipe, ends).catch(() => pipe.close());
    })();
    return { route: running.route, stop: () => running.stop() };
}
async function serve(pipe: MessagePipe, ends: Map<string, Promise<PipeEnd>>) {
    const reader = pipe.messages[Symbol.asyncIterator]();
    const first = await reader.next();
    if (first.done) return;
    const command = hear(first.value);
    switch (command.do) {
        case 'echo':
            if (command.name) ends.set(command.name, pipe.closed);
            for (;;) {
                const next = await reader.next();
                if (next.done) return;
                await pipe.send(next.value);
            }
        case 'send':
            for (let index = 0; index < command.count; index++) await pipe.send(numbered(index, command.bytes));
            break;
        case 'close':
            await pipe.send(encoder.encode('goodbye'));
            pipe.close();
            break;
        case 'hold': {
            await pause(command.ms);
            let count = 0;
            while (count < command.count && !(await reader.next()).done) count++;
            await pipe.send(say(count));
            break;
        }
        case 'ended':
            await pipe.send(say(await within(ends.get(command.name) ?? Promise.resolve('unknown'), '', 10_000).catch(() => 'still open')));
            break;
    }
}

export interface ProviderSubject {
    device: DeviceProvider;
    /** From `serveProviderChecks`. */
    route: Route;
    /** Drops every open connection the way a lost network does. Without it, the loss check is skipped. */
    cut?: () => void | Promise<void>;
}
export interface CheckResult { name: string; ok: boolean; skipped?: true; problem?: string; ms: number }

type Check = (subject: ProviderSubject, connect: (command: Command) => Promise<{ pipe: MessagePipe; next(): Promise<Uint8Array | undefined> }>) => Promise<void>;

export const providerChecks: Record<string, Check> = {
    async 'its route is valid'({ route, device }) {
        check(isRoute(route), 'the route is not valid, or is larger than 1 KB');
        check(route.provider === device.id, 'the route names another provider');
    },
    async 'messages of every size arrive unchanged'(_subject, connect) {
        const { pipe, next } = await connect({ do: 'echo' });
        for (const size of [4, 5, 1000, 16_384, 65_535, MAX_MESSAGE_BYTES]) {
            const message = numbered(size, size);
            await pipe.send(message);
            check(same(await next(), message), `${size} bytes came back changed`);
        }
    },
    async 'a message may be reused after sending'(_subject, connect) {
        const { pipe, next } = await connect({ do: 'echo' });
        const message = numbered(1, 1000);
        await pipe.send(message);
        message.fill(0);
        check(same(await next(), numbered(1, 1000)), 'the message changed after it was sent');
    },
    async 'a message above the limit is refused and the pipe still works'(_subject, connect) {
        const { pipe, next } = await connect({ do: 'echo' });
        await rejects(pipe.send(new Uint8Array(MAX_MESSAGE_BYTES + 1)), 'a message above 64 KB was accepted');
        await pipe.send(numbered(2, 10));
        check(same(await next(), numbered(2, 10)), 'the pipe stopped working');
    },
    async '1,000 messages arrive in order, once, both ways'(_subject, connect) {
        const { pipe, next } = await connect({ do: 'echo' });
        const sending = (async () => {
            for (let index = 0; index < 1000; index++) await pipe.send(numbered(index, 100 + (index % 50)));
        })();
        for (let index = 0; index < 1000; index++)
            check(same(await next(), numbered(index, 100 + (index % 50))), `message ${index} is wrong`);
        await sending;
    },
    async '5 MB arrives whole'(_subject, connect) {
        const { next } = await connect({ do: 'send', count: 80, bytes: MAX_MESSAGE_BYTES });
        for (let index = 0; index < 80; index++) check(same(await next(), numbered(index, MAX_MESSAGE_BYTES)), `piece ${index} is wrong`);
    },
    async 'pipes do not mix'(_subject, connect) {
        await Promise.all([1, 2, 3].map(async (which) => {
            const { pipe, next } = await connect({ do: 'echo' });
            for (let index = 0; index < 50; index++) {
                await pipe.send(numbered(which * 1000 + index, 64));
                check(same(await next(), numbered(which * 1000 + index, 64)), 'a message reached another pipe');
            }
        }));
    },
    async 'sending waits when the other end is not reading'(_subject, connect) {
        const count = 512;
        const { pipe, next } = await connect({ do: 'hold', ms: 1500, count });
        let sent = 0;
        const sending = (async () => {
            for (; sent < count; sent++) await pipe.send(numbered(sent, MAX_MESSAGE_BYTES));
        })();
        await pause(1000);
        const early = sent;
        await within(sending, 'sending never continued', 60_000);
        check(early < count, '32 MB was accepted with nobody reading');
        check(decoder.decode(await next()) === String(count), 'some messages did not arrive');
    },
    async 'closing here ends both sides as closed'(_subject, connect) {
        const name = 'closing-' + Math.random();
        const { pipe, next } = await connect({ do: 'echo', name });
        await pipe.send(numbered(1, 8));
        await next();
        pipe.close();
        pipe.close();
        check(await within(pipe.closed, 'closed never settled') === 'closed', 'this side did not end as closed');
        check(await next() === undefined, 'messages did not finish');
        await rejects(pipe.send(numbered(2, 8)), 'a closed pipe still sends');
        const asked = await connect({ do: 'ended', name });
        check(JSON.parse(decoder.decode(await asked.next())) === 'closed', 'the other side did not end as closed');
    },
    async 'the last message before closing arrives'(_subject, connect) {
        for (let round = 0; round < 10; round++) {
            const { pipe, next } = await connect({ do: 'close' });
            check(decoder.decode(await next()) === 'goodbye', 'the last message was lost');
            check(await next() === undefined, 'messages did not finish');
            check(await within(pipe.closed, 'closed never settled') === 'closed', 'it did not end as closed');
        }
    },
    async 'connecting can be given up'({ device, route }) {
        const before = new AbortController();
        before.abort();
        await rejects(device.connect(route, before.signal), 'it connected after being given up');
        const during = new AbortController();
        const attempt = device.connect(route, during.signal);
        during.abort();
        // Being already connected is fine. Hanging is not.
        await within(attempt.then((pipe) => pipe.close(), () => {}), 'giving up did not end it', 5000);
    },
    async 'a wrong address fails instead of hanging'({ device, route }) {
        const signal = AbortSignal.timeout(15_000);
        await rejects(device.connect({ ...route, data: 'nobody' }, signal).then(async (pipe) => {
            if (await pipe.closed === 'closed') return;
            throw new Error('ended');
        }), 'a wrong address connected');
    },
    async 'a lost connection says so, and connecting again works'({ cut }, connect) {
        const { pipe, next } = await connect({ do: 'echo' });
        await pipe.send(numbered(1, 8));
        await next();
        await cut!();
        check(await within(pipe.closed, 'the loss went unnoticed', 60_000) === 'lost', 'it did not end as lost');
        check(await next() === undefined, 'messages did not finish');
        await rejects(pipe.send(numbered(2, 8)), 'a lost pipe still sends');
        const again = await connect({ do: 'echo' });
        await again.pipe.send(numbered(3, 8));
        check(same(await again.next(), numbered(3, 8)), 'the new connection does not work');
    },
};

/** Runs on the device end, in Node or in a page. Never rejects. */
export async function runProviderChecks(subject: ProviderSubject, only?: (name: string) => boolean): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    for (const [name, run] of Object.entries(providerChecks)) {
        if (only && !only(name)) continue;
        if (name.startsWith('a lost connection') && !subject.cut) {
            results.push({ name, ok: true, skipped: true, ms: 0 });
            continue;
        }
        const opened: MessagePipe[] = [];
        const connect = async (command: Command) => {
            const pipe = await within(subject.device.connect(subject.route, AbortSignal.timeout(30_000)), 'it did not connect', 31_000);
            opened.push(pipe);
            const reader = pipe.messages[Symbol.asyncIterator]();
            await pipe.send(say(command));
            return {
                pipe,
                next: async () => {
                    const result = await within(reader.next(), 'nothing arrived', 60_000);
                    return result.done ? undefined : result.value;
                },
            };
        };
        const started = Date.now();
        try {
            await run(subject, connect);
            results.push({ name, ok: true, ms: Date.now() - started });
        } catch (error) {
            results.push({ name, ok: false, problem: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
        } finally {
            for (const pipe of opened) pipe.close();
        }
    }
    return results;
}

/** For the host end alone: the address survives a restart, and stopping ends every pipe. */
export async function runHostChecks(createHost: () => HostProvider, device: DeviceProvider): Promise<CheckResult[]> {
    const started = Date.now();
    const name = 'stopping ends every pipe, and a restart keeps the address';
    try {
        const first = await serveProviderChecks(createHost());
        const pipe = await within(device.connect(first.route, AbortSignal.timeout(30_000)), 'it did not connect', 31_000);
        await pipe.send(say({ do: 'echo' }));
        await pipe.send(numbered(1, 8));
        check(!(await pipe.messages[Symbol.asyncIterator]().next()).done, 'nothing arrived');
        await within(first.stop(), 'stopping never finished');
        await within(pipe.closed, 'the pipe stayed open after stopping', 60_000);
        const second = await serveProviderChecks(createHost());
        try {
            check(second.route.data === first.route.data, 'the address changed');
            const again = await within(device.connect(second.route, AbortSignal.timeout(30_000)), 'it did not connect again', 31_000);
            await again.send(say({ do: 'echo' }));
            await again.send(numbered(2, 8));
            const answer = await again.messages[Symbol.asyncIterator]().next();
            check(!answer.done && same(answer.value, numbered(2, 8)), 'it does not work after a restart');
            again.close();
        } finally {
            await second.stop();
        }
        return [{ name, ok: true, ms: Date.now() - started }];
    } catch (error) {
        return [{ name, ok: false, problem: error instanceof Error ? error.message : String(error), ms: Date.now() - started }];
    }
}
