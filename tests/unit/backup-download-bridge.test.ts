// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../../public/streamsaver/mitm.html', import.meta.url), 'utf8');
const script = html.split('<script>')[1]!.split('</script>')[0]!;

describe('backup streaming download bridge', () => {
    it.each(['frame', 'popup'])('only accepts the owning same-origin %s before and after worker readiness', async mode => {
        const origin = 'https://chat.example.test';
        const owner = { postMessage: vi.fn() };
        const worker = { scriptURL: origin + '/streamsaver/sw.js', postMessage: vi.fn() };
        const receiver = { onmessage: (() => {}) as (event: unknown) => void,
            opener: mode === 'popup' ? owner : null, parent: mode === 'frame' ? owner : null };
        const registration = Promise.withResolvers<unknown>();
        runInNewContext(script, { window: receiver, location: new URL(origin + '/streamsaver/mitm.html'),
            document: { referrer: '' }, navigator: { serviceWorker: { getRegistration: () => registration.promise } },
            Headers, URL, URLSearchParams, console: { info() {}, warn() {} } });
        function messages() {
            for (const [source, senderOrigin] of [[owner, 'https://other.example.test'], [{}, origin], [null, origin], [owner, origin]]) {
                receiver.onmessage({ source, origin: senderOrigin, data: { pathname: 'fixture', headers: {}, transferringReadable: true }, ports: [{}] });
            }
        }
        messages();
        registration.resolve({ active: worker, scope: origin + '/streamsaver/' });
        await new Promise(resolve => setImmediate(resolve));
        expect(worker.postMessage).toHaveBeenCalledTimes(1);
        messages();
        expect(worker.postMessage).toHaveBeenCalledTimes(2);
    });
});
