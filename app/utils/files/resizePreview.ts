import { classifyFileBlob } from '~~/shared/files/file-kind';

// File intake is also imported by the server, where the DOM canvas API
// is absent. Describe only the optional browser fallback used here.
interface PreviewContext {
    drawImage(image: ImageBitmap, x: number, y: number, width: number, height: number): void;
    getImageData?(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
}
interface PreviewCanvas {
    width: number;
    height: number;
    getContext(type: '2d'): PreviewContext | null;
    toBlob(callback: (blob: Blob | null) => void, type: string, quality: number): void;
}

async function isStaticPng(blob: Blob): Promise<boolean> {
    let offset = 8;
    // A malformed file can contain a very long run of tiny ancillary chunks.
    // Leave it to the native renderer once the bounded scan is exhausted.
    for (let i = 0; i < 128 && offset + 12 <= blob.size; i++) {
        const part = blob.slice(offset, offset + 8);
        const buffer = typeof part.arrayBuffer === 'function' ? await part.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(part);
        });
        const header = new Uint8Array(buffer);
        const size = new DataView(header.buffer).getUint32(0);
        const type = String.fromCharCode(...header.slice(4));
        if (size > blob.size - offset - 12 || type === 'acTL') return false;
        if (type === 'IDAT') return true;
        if (type === 'IEND') return false;
        offset += size + 12;
    }
    return false;
}

// Share three slots across surfaces. A typical 12 MP photo needs roughly
// 48 MiB of RGBA pixels before canvas encoding, so decode it on its own.
let active = 0;
const waiting: Array<{ slots: number; start: () => void }> = [];
function drain() {
    while (waiting.length && active + waiting[0]!.slots <= 3) {
        const next = waiting.shift()!;
        active += next.slots;
        next.start();
    }
}

export async function withPreviewAdmission<T>(work: () => Promise<T>, signal?: AbortSignal,
    estimatedPixels = 0): Promise<T | undefined> {
    const slots = estimatedPixels > 8_000_000 ? 3 : estimatedPixels > 4_000_000 ? 2 : 1;
    const acquired = await new Promise<boolean>(resolve => {
        if (signal?.aborted) { resolve(false); return; }
        const cancel = () => {
            const index = waiting.indexOf(task);
            if (index < 0) return;
            waiting.splice(index, 1);
            resolve(false);
            drain();
        };
        const task = { slots, start: () => { signal?.removeEventListener('abort', cancel); resolve(true); } };
        signal?.addEventListener('abort', cancel, { once: true });
        waiting.push(task);
        drain();
    });
    if (!acquired) return undefined;
    try {
        return await work();
    } finally {
        active -= slots;
        drain();
    }
}

/** Prefer lossless PNG for small diagrams and transparency. Large opaque
 * photos can be much smaller in a format the browser actually encodes. */
async function encodePreview(
    type: string,
    width: number,
    height: number,
    context: PreviewContext,
    encode: (format: string, quality: number) => Promise<Blob | null>
) {
    const preview = await encode(type, 0.88);
    if (!preview || type !== 'image/png' || preview.size <= 384 * 1024) return preview;
    try {
        if (!context.getImageData) return preview;
        const pixels = context.getImageData(0, 0, width, height).data;
        for (let i = 3; i < pixels.length; i += 4) {
            if (pixels[i] !== 255) return preview;
        }
        let compact = await encode('image/webp', 0.9).catch(() => null);
        if (!compact?.size || compact.type !== 'image/webp') compact = await encode('image/jpeg', 0.92);
        if (compact && compact.size > 0 && compact.size < preview.size &&
            (compact.type === 'image/webp' || compact.type === 'image/jpeg')) return compact;
    } catch { /* Lossless preview is already usable. */ }
    return preview;
}

/** Preserve formats that may contain animation. Bound height as well as
 * width so a very tall screenshot cannot allocate an unbounded canvas. */
export async function resizePreview(blob: Blob, maxWidth: number, current: () => boolean = () => true,
    admitted: () => void = () => {}, signal?: AbortSignal, source?: { width?: number; height?: number }): Promise<Blob> {
    if (typeof createImageBitmap !== 'function' || !['image/jpeg', 'image/png'].includes(blob.type)) return blob;
    return await withPreviewAdmission(async () => {
        let bitmap: ImageBitmap | undefined;
        try {
            if (!current()) return blob;
            admitted();
            if ((await classifyFileBlob(blob)).kind !== 'image') return blob;
            if (blob.type === 'image/png' && !(await isStaticPng(blob))) return blob;
            if (!current() || signal?.aborted) return blob;
            bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
            if (!current() || signal?.aborted) return blob;
            const scale = Math.min(maxWidth / bitmap.width, 2 * maxWidth / bitmap.height);
            if (scale >= 1) return blob;
            const width = Math.max(1, Math.round(bitmap.width * scale));
            const height = Math.max(1, Math.round(bitmap.height * scale));
            let preview: Blob | null;
            if (typeof OffscreenCanvas !== 'undefined') {
                const canvas = new OffscreenCanvas(width, height);
                const context = canvas.getContext('2d');
                if (!context) return blob;
                context.drawImage(bitmap, 0, 0, width, height);
                preview = await encodePreview(blob.type, width, height, context,
                    (type, quality) => canvas.convertToBlob({ type, quality }));
            } else {
                const browser = globalThis as { document?: { createElement(tag: 'canvas'): PreviewCanvas } };
                const canvas = browser.document?.createElement('canvas');
                if (!canvas) return blob;
                canvas.width = width;
                canvas.height = height;
                const context = canvas.getContext('2d');
                if (!context) return blob;
                context.drawImage(bitmap, 0, 0, width, height);
                preview = await encodePreview(blob.type, width, height, context,
                    (type, quality) => new Promise(resolve => canvas.toBlob(resolve, type, quality)));
            }
            return preview && preview.size > 0 && preview.size < blob.size && (preview.type === 'image/webp' || preview.type === 'image/jpeg' || preview.type === 'image/png') ? preview : blob;
        } catch {
            return blob;
        } finally {
            bitmap?.close();
        }
    }, signal, source?.width && source.height ? source.width * source.height : blob.size) ?? blob;
}
