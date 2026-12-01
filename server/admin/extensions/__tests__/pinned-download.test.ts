import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { fetchZipFromUrl } from '../url-fetch';

const transport = vi.hoisted(() => ({ status: 200 }));
vi.mock('node:dns/promises', () => ({ resolve: async () => ['8.8.8.8'] }));
vi.mock('node:https', () => ({
    request(options: { family: number }, receive: (response: Readable) => void) {
        // The pinning lookup returns a single IPv4 address. Node's default
        // dual-stack lookup expects an array when no family is specified.
        expect(options.family).toBe(4);
        return Object.assign(new EventEmitter(), {
            end() {
                const chunks = transport.status === 200 ? [Buffer.from('504b0304', 'hex')] : [];
                queueMicrotask(() => receive(Object.assign(Readable.from(chunks), {
                    statusCode: transport.status, headers: {},
                })));
            },
        });
    },
}));

describe('native extension download', () => {
    it.each([200, 204, 205, 304])('settles the download for HTTP %i', async status => {
        transport.status = status;
        const download = fetchZipFromUrl('https://example.com/plugin.zip');
        if (status === 200) await expect(download).resolves.toEqual(Buffer.from('504b0304', 'hex'));
        else await expect(download).rejects.toThrow(status === 304 ? /304/ : /empty response|No response body/);
    });
});
