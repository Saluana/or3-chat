import { LinkError } from '../../contract/errors.ts';
import type { DeviceProvider } from '../../contract/provider.ts';
import type { Identity, IrohPipe } from '../../../iroh-web/dist/iroh.js';
import { messagePipe } from './pipe.ts';
import { DEVELOPMENT_RELAYS, readRoute } from './route.ts';

async function release(pipe: IrohPipe) {
    try {
        await pipe.close();
    } finally {
        pipe.free();
    }
}

const HOOK_MS = 5_000;
/** Well inside the day for which OR3 lets a device's ID through its relay. */
const ASK_AGAIN_MS = 12 * 60 * 60_000;

export interface IrohDeviceOptions {
    /** Workspace admission is mandatory for every connection, including retries. */
    workspace?: boolean;
    /** Our own relay's address, or `development` for iroh's public ones. Asked for each connection. */
    relayUrl(): string | undefined | Promise<string | undefined>;
    /**
     * OR3's own relay lets in only the IDs OR3 knows. This is the moment to tell it both: the
     * computer's and this page's. Not called for every reconnect. Connecting goes on without an
     * answer, because the relay decides, and it still knows a page when OR3 itself is away.
     */
    beforeConnect?(ids: { host: string; device: string }, signal: AbortSignal): Promise<unknown>;
}

/** This page's name on the relay. One connection at a time, because the relay serves only the newest. */
interface Name {
    identity: Identity;
    host?: string;
    askAt: number;
}

export function createIrohDeviceProvider({ relayUrl, beforeConnect, workspace }: IrohDeviceOptions): DeviceProvider {
    // Kept in memory only. A copied tab would copy a stored name, and the two would push each other out.
    const unused: Name[] = [];

    async function introduce(name: Name, host: string, relay: string, signal: AbortSignal) {
        if (workspace && (!beforeConnect || relay === DEVELOPMENT_RELAYS)) throw new LinkError('no_relay');
        if (!beforeConnect || relay === DEVELOPMENT_RELAYS || (!workspace && name.host === host && Date.now() < name.askAt)) return;
        const limit = AbortSignal.any([signal, AbortSignal.timeout(HOOK_MS)]);
        try {
            const result = await Promise.race([
                beforeConnect({ host, device: name.identity.id }, limit),
                new Promise((_, reject) => limit.addEventListener('abort', reject, { once: true })),
            ]);
            if (workspace && result !== true) throw new LinkError('no_relay');
            name.host = host;
            name.askAt = Date.now() + ASK_AGAIN_MS;
        } catch {
            signal.throwIfAborted();
            if (workspace) throw new LinkError('no_relay');
        }
    }

    return {
        id: workspace ? 'workspace-iroh' : 'iroh',
        async connect(route, signal) {
            signal.throwIfAborted();
            const chosen = await relayUrl();
            signal.throwIfAborted();
            if (!chosen) throw new LinkError('no_relay');
            const { id, relay } = readRoute(route, chosen);
            const cancel = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
            const open = async () => {
                const wasm = await import('../../../iroh-web/dist/iroh.js');
                await wasm.default();
                cancel.throwIfAborted();
                const name = unused.pop() ?? { identity: new wasm.Identity(), askAt: 0 };
                let pipe: IrohPipe;
                try {
                    await introduce(name, id, chosen, cancel);
                    pipe = await wasm.IrohPipe.connect(name.identity, id, relay);
                } catch (error) {
                    name.askAt = 0;
                    unused.push(name);
                    throw error;
                }
                const end = () => release(pipe).finally(() => unused.push(name));
                if (cancel.aborted) {
                    await end();
                    cancel.throwIfAborted();
                }
                return messagePipe({
                    send: (frame) => pipe.send(frame),
                    receive: () => pipe.receive(),
                    close: () => {
                        void end().catch(() => {});
                    },
                });
            };
            return new Promise((resolve, reject) => {
                const abort = () => reject(signal.aborted ? signal.reason : new LinkError('host_unreachable'));
                cancel.addEventListener('abort', abort, { once: true });
                void open()
                    .then((pipe) => {
                        if (cancel.aborted) pipe.close();
                        else resolve(pipe);
                    }, abort)
                    .finally(() => cancel.removeEventListener('abort', abort));
            });
        },
    };
}
