import { describe, expect, it } from 'vitest';
import {
    createRpcCancel,
    createRpcError,
    createRpcEvent,
    createRpcRequest,
    createRpcResponse,
    measureWireValue,
    parseRpcEnvelope,
    RPC_ENVELOPE_VERSION,
    RPC_MAX_MESSAGE_BYTES,
    serializeRpcEnvelope,
} from '../rpc-envelope';

describe('rpc-envelope (8.1)', () => {
    it('normalizes an unknown wire failure to internal', () => {
        const error = createRpcError({ id: 'req-1', code: 'internal', message: 'failed' });
        expect(parseRpcEnvelope({ ...error, code: 'future-code' })).toMatchObject({
            ok: true, envelope: { kind: 'error', code: 'internal' },
        });
    });
    it('parses each message kind', () => {
        const fixtures = [
            createRpcRequest({ id: 'req-1', method: 'storage.get', params: { key: 'a' } }),
            createRpcResponse({ id: 'req-1', result: { value: 1 } }),
            createRpcError({ id: 'req-1', code: 'grant-denied', message: 'nope' }),
            createRpcEvent({ id: 'evt-1', name: 'hooks.fired', payload: { hook: 'x' } }),
            createRpcCancel({ id: 'req-1', reason: 'user' }),
        ];
        for (const envelope of fixtures) {
            const parsed = parseRpcEnvelope(envelope);
            expect(parsed.ok).toBe(true);
            if (parsed.ok) {
                expect(parsed.envelope.v).toBe(RPC_ENVELOPE_VERSION);
                expect(parsed.envelope.kind).toBe(envelope.kind);
            }
        }
    });

    it('rejects unknown versions', () => {
        const parsed = parseRpcEnvelope({
            v: 99,
            kind: 'request',
            id: 'req-1',
            method: 'storage.get',
            params: {},
        });
        expect(parsed).toEqual({
            ok: false,
            code: 'unknown-version',
            message: 'Unsupported RPC envelope version: 99',
        });
    });

    it('rejects malformed IDs', () => {
        for (const id of ['', 'has space', 'bad/id', 'x'.repeat(129)]) {
            const parsed = parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id,
                method: 'storage.get',
                params: {},
            });
            expect(parsed.ok).toBe(false);
            if (!parsed.ok) {
                expect(parsed.code).toBe('malformed-id');
            }
        }
    });

    it('rejects invalid payloads', () => {
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-1',
                method: '',
                params: {},
            }).ok
        ).toBe(false);
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-1',
                method: 'storage.get',
                params: [],
            }).ok
        ).toBe(false);
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'response',
                id: 'req-1',
                ok: false,
                result: null,
            }).ok
        ).toBe(false);
        expect(parseRpcEnvelope(null).ok).toBe(false);
        expect(parseRpcEnvelope('not-json{').ok).toBe(false);
    });

    it('charges UTF-8 widths and conservative escapes in nested keys and values', () => {
        const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('');
        for (const [text, width] of [
            ['', 0],
            [' \x7f', 2],
            ['\x80\u07ff', 4],
            ['\u0800\ud7ff\ue000\uffff', 12],
            ['\u{10000}\u{10ffff}', 8],
            ['"\\', 4],
            [controls, 32 * 6],
            ['\ud800x\udfff', 13],
        ] as const) {
            const value = { [text]: [text] };
            const bytes = 9 + 2 * width; // {"":[""]}
            expect(measureWireValue(value, { maxBytes: bytes })).toEqual({
                ok: true, bytes, nodes: 3,
            });
            expect(measureWireValue(value, { maxBytes: bytes - 1 })).toMatchObject({
                ok: false, code: 'oversized',
            });
        }
    });

    it('enforces the byte ceiling for decoded and raw requests independently', () => {
        const request = createRpcRequest({ id: 'r', method: 'get', params: { key: '😀' } });
        const raw = serializeRpcEnvelope(request);
        const measured = measureWireValue(request);
        if (!measured.ok) throw new Error(measured.message);
        const rawBytes = new TextEncoder().encode(raw).byteLength;
        for (const [input, maxBytes] of [[request, measured.bytes], [raw, rawBytes]] as const) {
            expect(parseRpcEnvelope(input, { maxBytes }).ok).toBe(true);
            expect(parseRpcEnvelope(input, { maxBytes: maxBytes - 1 })).toMatchObject({
                ok: false, code: 'oversized',
            });
        }
        expect(parseRpcEnvelope(' ' + raw, { maxBytes: rawBytes })).toMatchObject({
            ok: false, code: 'oversized',
        });
    });

    it('rejects oversized messages', () => {
        const huge = 'x'.repeat(RPC_MAX_MESSAGE_BYTES + 1);
        const parsed = parseRpcEnvelope(huge);
        expect(parsed).toMatchObject({ ok: false, code: 'oversized' });

        const envelope = createRpcRequest({
            id: 'req-1',
            method: 'storage.set',
            params: { key: 'a', value: 'y'.repeat(1000) },
        });
        expect(parseRpcEnvelope(envelope, { maxBytes: 100 })).toMatchObject({
            ok: false,
            code: 'oversized',
        });
    });

    it('measures structured-clone objects, not just serialized strings (finding 3)', () => {
        // The form postMessage actually delivers: an object with a large params
        // value. It must be refused without a caller-supplied serialized size.
        const envelope = createRpcRequest({
            id: 'req-big',
            method: 'storage.set',
            params: { key: 'a', value: 'y'.repeat(4096) },
        });
        expect(parseRpcEnvelope(envelope, { maxBytes: 1024 })).toMatchObject({
            ok: false,
            code: 'oversized',
        });
        expect(parseRpcEnvelope(envelope, { maxBytes: 64 * 1024 }).ok).toBe(true);

        // The measurement is conservative for non-ASCII and escapes.
        const wide = createRpcRequest({
            id: 'req-wide',
            method: 'storage.set',
            params: { value: '😀'.repeat(64) },
        });
        expect(parseRpcEnvelope(wide, { maxBytes: 64 }).ok).toBe(false);
    });

    it('rejects unsupported values, circular references and excessive nesting', () => {
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-fn',
                method: 'storage.get',
                params: { fn: () => 1 },
            })
        ).toMatchObject({ ok: false, code: 'invalid-envelope' });

        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-bigint',
                method: 'storage.get',
                params: { big: 10n },
            })
        ).toMatchObject({ ok: false, code: 'invalid-envelope' });

        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-nan',
                method: 'storage.get',
                params: { n: Number.NaN },
            })
        ).toMatchObject({ ok: false, code: 'invalid-envelope' });

        const circular: Record<string, unknown> = { value: 1 };
        circular.self = circular;
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-circular',
                method: 'storage.get',
                params: circular,
            })
        ).toMatchObject({ ok: false, code: 'invalid-envelope' });

        let deep: unknown = 1;
        for (let index = 0; index < 64; index += 1) deep = { nested: deep };
        expect(
            parseRpcEnvelope({
                v: 1,
                kind: 'request',
                id: 'req-deep',
                method: 'storage.get',
                params: { deep },
            })
        ).toMatchObject({ ok: false, code: 'oversized' });
    });
});
