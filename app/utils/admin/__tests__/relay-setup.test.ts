/** The folder an owner downloads, and the check that decides whether their relay works. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { checkRelay, relayAnswers, type RelayCheckParts } from '../relay-check';
import { downloadRelayFolder, relayFolder } from '../relay-folder';

const folder = { url: 'https://relay.example.com/', contact: "o'neil@example.com", or3: 'https://or3.example.com/admin', secret: 'a'.repeat(64) };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the relay folder', () => {
    it('is ready to start, with nothing left to fill in', () => {
        const files = relayFolder(folder);
        expect(Object.keys(files)).toEqual(['READ ME.txt', 'compose.yaml', 'gate.conf.template', 'relay.toml', '.env']);
        expect(files['relay.toml']).toContain('hostname = "relay.example.com"\ncontact = "o\'neil@example.com"');
        expect(files['.env']).toBe(`OR3_URL=https://or3.example.com\nOR3_AGENT_RELAY_TOKEN=${'a'.repeat(64)}\n`);
        expect(Object.values(files).join()).not.toMatch(/you@example\.com|Change hostname/);
        // The secret is in one file only.
        expect(Object.values(files).filter(text => text.includes(folder.secret))).toHaveLength(1);
        expect(() => relayFolder({ ...folder, secret: 'x\nEVIL=1' })).toThrow();
    });

    it('downloads as one zip with one folder in it', async () => {
        let blob!: Blob;
        vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (made: Blob) => { blob = made; return 'blob:x'; }, revokeObjectURL: () => {} }));
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        await downloadRelayFolder(folder);
        expect(click).toHaveBeenCalled();
        const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
        expect(Object.keys(files)).toContain('or3-relay/.env');
        expect(strFromU8(files['or3-relay/compose.yaml']!)).toContain('n0computer/iroh-relay');
    });
});

describe('checking a relay', () => {
    const run = async (heard: string[], { answer = 'yes', found = true }: { answer?: 'yes' | 'no' | 'blocked'; found?: boolean } = {}) => {
        const connect = vi.fn(async () => { throw new Error('nobody there'); });
        const relay = { source: 'admin', url: folder.url };
        const post = vi.fn(async ({ action }: Record<string, unknown>) =>
            action === 'check' ? { url: folder.url, found } : { heard: heard.length > 1 ? heard.shift() : heard[0], relay });
        const parts = { dial: async () => ({ id: 'me', connect }), post, wait: async () => {} } as unknown as RelayCheckParts;
        return { result: await checkRelay({}, async () => answer, parts), connect };
    };

    it('passes only when the relay itself asked OR3', async () => {
        const { result, connect } = await run(['nothing', 'nothing', 'asked']);
        expect(result).toMatchObject({ ok: true, relay: { url: folder.url } });
        expect(connect).toHaveBeenCalledWith(folder.url);
    });

    it.each([
        ['name', { answer: 'no', found: false }, ['nothing']],
        ['silent', { answer: 'no' }, ['nothing']],
        ['blocked', { answer: 'blocked' }, ['nothing']],
        ['secret', {}, ['nothing', 'wrong_secret']],
        ['secret', {}, ['old_relay']],
        ['no_way_back', {}, ['nothing']],
        ['late', {}, ['ended']],
    ] as const)('names the one thing to fix: %s', async (reason, options, heard) => {
        expect((await run([...heard], options)).result).toEqual({ ok: false, reason });
    });

    it('tells a page that may not ask from a relay that does not answer', async () => {
        const refuse = (blockedURI?: string) => vi.stubGlobal('fetch', async () => {
            if (blockedURI) document.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), { blockedURI }));
            throw new TypeError('Failed to fetch');
        });
        refuse('https://relay.example.com/');
        expect(await relayAnswers(folder.url)).toBe('blocked');
        refuse('https://other.example.com/');
        expect(await relayAnswers(folder.url)).toBe('no');
        vi.stubGlobal('fetch', async () => ({ type: 'opaque' }));
        expect(await relayAnswers(folder.url)).toBe('yes');
    });
});
