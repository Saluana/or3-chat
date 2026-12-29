import { createOrRefFile } from '~/db/files';
import { dataUrlToBlob, fetchImageBlob } from '~/utils/chat/files';
import { TRANSPARENT_PIXEL_GIF_DATA_URI } from '~/utils/chat/imagePlaceholders';

/**
 * Stores one image from a streamed reply. The owner is checked after each wait.
 * Callers make their own check before starting and again before changing the reply.
 */
export async function saveGeneratedImage(url: string, signal: AbortSignal, owner: { assertCurrent(): void }) {
    const blob = url.startsWith('data:image/') ? dataUrlToBlob(url)
        : /^https?:/.test(url) ? await fetchImageBlob(url, signal) : null;
    owner.assertCurrent();
    if (!blob) throw new Error('The generated image could not be saved.');
    const { hash } = await createOrRefFile(blob, 'gen-image', owner);
    return { hash, placeholder: `![file-hash:${hash}](${TRANSPARENT_PIXEL_GIF_DATA_URI})` };
}

export function skippedImagesNote(skipped: number, limit: number): string {
    return `\n\n${skipped} generated ${skipped === 1 ? 'image was' : 'images were'} not saved. This workspace allows ${limit} per reply.`;
}
