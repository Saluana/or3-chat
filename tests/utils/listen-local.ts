import { once } from 'node:events';
import type { Server } from 'node:net';

// Reject immediately on bind errors. A callback-only listen leaves the test
// waiting for its entire timeout when a sandbox denies loopback access.
export async function listenLocal(server: Server): Promise<number> {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test server address');
    return address.port;
}
