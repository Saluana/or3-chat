import type { RemoteCapabilityResponse } from '~~/shared/plugins/isolation/capability-bridge';

/** Reduce unusually large JPEGs before sending them through the worker's 256 KiB RPC channel. */
export async function preparePortableImageResponse(response: RemoteCapabilityResponse): Promise<RemoteCapabilityResponse> {
    if (!response.ok) return response;
    const jpeg = (response.result as { jpeg?: unknown } | null)?.jpeg;
    if (typeof jpeg === 'string') {
        if (jpeg.length <= 240_000) return { ok: true, result: { jpeg } };
        try {
            const decoded = atob(jpeg);
            const bytes = new Uint8Array(decoded.length);
            for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
            const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            try {
                canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
                for (const quality of [0.84, 0.72, 0.58, 0.42, 0.25, 0.14, 0.07, 0.02]) {
                    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                    if (blob && blob.size <= 180_000) {
                        const bytes = new Uint8Array(await blob.arrayBuffer());
                        let binary = '';
                        for (let i = 0; i < bytes.length; i += 8192) {
                            binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
                        }
                        return { ok: true, result: { jpeg: btoa(binary) } };
                    }
                }
            } finally {
                bitmap.close();
            }
        } catch {
            // Delivery can fail without crashing the pane or discarding the other options.
        }
    }
    return { ok: false, code: 'unavailable', message: 'This image could not be displayed. The request may have been billed.' };
}
