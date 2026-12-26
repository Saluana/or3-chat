import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { bytesToBase64 } from '../bytes-to-base64';

describe('bytesToBase64', () => {
    it('uses the available encoder on the view with standard defaults', () => {
        const bytes = new Uint8Array([0, 251, 255, 0]).subarray(1, 3);
        const encode = vi.fn(function (this: Uint8Array) {
            return Buffer.from(this).toString('base64');
        });
        Object.defineProperty(bytes, 'toBase64', { value: encode });
        expect(bytesToBase64(bytes)).toBe('+/8=');
        expect(encode).toHaveBeenCalledWith();
    });

    it.each([0, 1, 2, 3, 32769, 32770, 32771])(
        'preserves standard padding and round-trips a %i-byte view with and without native support',
        (size) => {
            const bytes = Uint8Array.from({ length: size + 2 }, (_, i) => i * 4 + 247)
                .subarray(1, size + 1);
            const expected = Buffer.from(bytes).toString('base64');
            expect(bytesToBase64(bytes)).toBe(expected);
            Object.defineProperty(bytes, 'toBase64', { value: undefined });
            const fallback = bytesToBase64(bytes);
            expect(fallback).toBe(expected);
            expect(Buffer.from(fallback, 'base64').equals(bytes)).toBe(true);
        }
    );
});
