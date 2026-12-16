import { afterEach, expect, it, vi } from 'vitest';
import { resizePreview, withPreviewAdmission } from '../resizePreview';

afterEach(() => vi.unstubAllGlobals());

it('keeps large photos out of concurrent decodes and releases waiters on cancellation', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const first = withPreviewAdmission(async () => {
        order.push('photo');
        await new Promise<void>(resolve => { finish = resolve; });
    }, undefined, 12_000_000);
    const cancel = new AbortController();
    const second = withPreviewAdmission(async () => { order.push('cancelled'); }, cancel.signal, 12_000_000);
    const third = withPreviewAdmission(async () => { order.push('tile'); });
    await Promise.resolve();
    cancel.abort();
    try { expect(order).toEqual(['photo']); } finally { finish(); }
    await Promise.all([first, second, third]);
    expect(order).toEqual(['photo', 'tile']);
});

it('resizes a large JPEG and closes the bitmap', async () => {
    const close = vi.fn();
    const bitmap = { width: 400, height: 200, close };
    const drawImage = vi.fn();
    const result = new Blob(['small'], { type: 'image/jpeg' });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return { drawImage }; } async convertToBlob(options: { type: string }) { return options.type === 'image/jpeg' ? result : new Blob(['unsupported'], { type: 'image/png' }); } });
    expect(await resizePreview(new Blob([new Uint8Array([255, 216, 255]), 'original'], { type: 'image/jpeg' }), 100)).toBe(result);
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 100, 50);
    expect(close).toHaveBeenCalledOnce();
});

it('returns the original when decoding is unavailable or fails, or the format may animate', async () => {
    const jpeg = new Blob(['original'], { type: 'image/jpeg' });
    vi.stubGlobal('createImageBitmap', undefined);
    expect(await resizePreview(jpeg, 100)).toBe(jpeg);
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('decode')));
    expect(await resizePreview(jpeg, 100)).toBe(jpeg);
    const gif = new Blob(['animated'], { type: 'image/gif' });
    expect(await resizePreview(gif, 100)).toBe(gif);
});

it('uses a regular canvas when OffscreenCanvas is unavailable', async () => {
    const close = vi.fn();
    const bitmap = { width: 300, height: 600, close };
    const drawImage = vi.fn();
    const result = new Blob(['x'], { type: 'image/jpeg' });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage }), toBlob: (cb: (b: Blob) => void) => cb(result) }) });
    const original = new Blob([new Uint8Array([255, 216, 255]), 'original'], { type: 'image/jpeg' });
    expect(await resizePreview(original, 100)).toBe(result);
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 100, 200);
    expect(close).toHaveBeenCalledOnce();
});

it('preserves animated PNG', async () => {
    const png = new Blob([new Uint8Array([137,80,78,71,13,10,26,10, 0,0,0,0, 97,99,84,76, 0,0,0,0])], { type: 'image/png' });
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    expect(await resizePreview(png, 100)).toBe(png);
    expect(decode).not.toHaveBeenCalled();
});

it.each(['transparent', 'webp', 'unsupported', 'rejected'] as const)('keeps alpha and negotiates compact opaque previews (%s)', async mode => {
    const input = new Blob([new Uint8Array([137,80,78,71,13,10,26,10, 0,0,0,0, 73,68,65,84, 0,0,0,0]),
        new Uint8Array(500_000)], { type: 'image/png' });
    const png = new Blob([new Uint8Array(400_000)], { type: 'image/png' });
    const drawImage = vi.fn();
    const bitmap = { width: 100, height: 4000, close: vi.fn() };
    const encode = vi.fn(async ({ type }: { type: string }) => {
        if (type === 'image/png') return png;
        if (type === 'image/webp') {
            if (mode === 'unsupported') return png;
            if (mode === 'rejected') throw new Error('Codec unavailable');
        }
        return new Blob(['compact'], { type });
    });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('OffscreenCanvas', class {
        getContext() {
            return { drawImage, getImageData: () => ({ data: [10, 20, 30, mode === 'transparent' ? 253 : 255] }) };
        }
        convertToBlob = encode;
    });
    const result = await resizePreview(input, 160);
    expect(result.type).toBe(mode === 'transparent' ? 'image/png' : mode === 'webp' ? 'image/webp' : 'image/jpeg');
    expect(encode).toHaveBeenCalledTimes(mode === 'transparent' ? 1 : mode === 'webp' ? 2 : 3);
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 8, 320);
    expect(bitmap.close).toHaveBeenCalledOnce();
});

it('resizes a static PNG', async () => {
    const png = new Blob([new Uint8Array([137,80,78,71,13,10,26,10, 0,0,0,0, 73,68,65,84, 0,0,0,0])], { type: 'image/png' });
    const result = new Blob(['x'], { type: 'image/png' });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 200, height: 100, close: vi.fn() }));
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return { drawImage: vi.fn() }; } async convertToBlob(options: { type: string }) { return options.type === 'image/png' ? result : new Blob(['unsupported'], { type: 'image/png' }); } });
    expect(await resizePreview(png, 100)).toBe(result);
});

it('shares three decode slots across preview sizes and skips invalidated waiting work', async () => {
    // Failures: independent consumer caps, leaked slots, and stale queued work.
    let active = 0;
    let maxActive = 0;
    const finish: Array<() => void> = [];
    const decode = vi.fn(() => new Promise<any>(resolve => {
        active++;
        maxActive = Math.max(maxActive, active);
        finish.push(() => { active--; resolve({ width: 2000, height: 1000, close: vi.fn() }); });
    }));
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return { drawImage() {} }; } async convertToBlob() { return new Blob(['x'], { type: 'image/webp' }); } });
    const blob = new Blob([new Uint8Array([255, 216, 255]), 'original'], { type: 'image/jpeg' });
    let valid = true;
    const jobs = [960, 160, 960, 160, 160].map((size, i) => resizePreview(blob, size, () => i !== 3 || valid));
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(3));
    valid = false;
    while (finish.length || decode.mock.calls.length < 4) {
        finish.shift()?.();
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    await Promise.all(jobs);
    expect(maxActive).toBe(3);
    expect(decode).toHaveBeenCalledTimes(4);
});
