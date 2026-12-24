import { LinkError } from '../../contract/errors.ts';
import type { DeviceProvider } from '../../contract/provider.ts';
import type { IrohPipe } from '../../../iroh-web/dist/iroh.js';
import { messagePipe } from './pipe.ts';
import { readRoute } from './route.ts';

async function release(pipe: IrohPipe) {
    try {
        await pipe.close();
    } finally {
        pipe.free();
    }
}

/** Omit relayUrl only for development with iroh's public relays. */
export function createIrohDeviceProvider(options: { relayUrl?: string } = {}): DeviceProvider {
    return {
        id: 'iroh',
        async connect(route, signal) {
            signal.throwIfAborted();
            const { id, relay } = readRoute(route, options.relayUrl);
            const cancel = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
            const open = async () => {
                const wasm = await import('../../../iroh-web/dist/iroh.js');
                await wasm.default();
                cancel.throwIfAborted();
                const pipe = await wasm.IrohPipe.connect(id, relay);
                if (cancel.aborted) {
                    await release(pipe);
                    cancel.throwIfAborted();
                }
                return messagePipe({
                    send: (frame) => pipe.send(frame),
                    receive: () => pipe.receive(),
                    close: () => {
                        void release(pipe).catch(() => {});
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
