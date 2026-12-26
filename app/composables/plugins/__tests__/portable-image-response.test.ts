// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preparePortableImageResponse } from '../portable-image-response';

afterEach(() => { vi.unstubAllGlobals(); });

describe('portable JPEG responses', () => {
    it('passes the exact size limit through without decoding', async () => {
        const jpeg = 'A'.repeat(240_000);
        const decode = vi.spyOn(globalThis, 'atob');
        try {
            const response = { ok: true, result: { jpeg } } as const;
            expect(await preparePortableImageResponse(response)).toEqual(response);
            expect(decode).not.toHaveBeenCalled();
        } finally {
            decode.mockRestore();
        }
    });

    it('preserves every byte value in the oversized JPEG sent to the bitmap decoder', async () => {
        const bytes = Buffer.alloc(180_001);
        for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
        const close = vi.fn();
        const bitmap = vi.fn(async (_blob: Blob) => ({ width: 1, height: 1, close }));
        vi.stubGlobal('createImageBitmap', bitmap);
        vi.stubGlobal('document', {
            createElement: () => ({
                getContext: () => ({ drawImage() {} }),
                toBlob: (callback: BlobCallback) => callback(new Blob([new Uint8Array([255, 0, 128])])),
            }),
        });

        const result = await preparePortableImageResponse({ ok: true, result: { jpeg: bytes.toString('base64') } });
        const [input] = bitmap.mock.calls[0]!;
        expect(input.type).toBe('image/jpeg');
        expect(Buffer.from(await input.arrayBuffer()).equals(bytes)).toBe(true);
        expect(result).toEqual({ ok: true, result: { jpeg: '/wCA' } });
        expect(close).toHaveBeenCalledOnce();
    });

    it('rejects malformed oversized input before bitmap creation', async () => {
        const bitmap = vi.fn();
        vi.stubGlobal('createImageBitmap', bitmap);
        const jpeg = 'A'.repeat(240_000) + '☃';
        expect(await preparePortableImageResponse({ ok: true, result: { jpeg } })).toMatchObject({
            ok: false, code: 'unavailable',
        });
        expect(bitmap).not.toHaveBeenCalled();
    });
});
