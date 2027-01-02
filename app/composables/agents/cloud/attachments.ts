import { decodeBase64 } from '../media';
import { previewType } from '~~/packages/agent-connector/src/contracts/reply-files';
import { extract } from '~/utils/projects/extract-document';
import { attachment, MAX_DOWNLOAD_BYTES, MAX_IMAGE_BYTES, type CloudAttachment, type ReplyFile } from '~~/shared/mcp/attachments';

const extensions = '.txt,.md,.csv,.json,.log,.ts,.tsx,.js,.jsx,.py,.vue,.html,.css,.yaml,.yml,.xml,.rs,.go,.sql,.sh';
export const accept = 'image/png,image/jpeg,image/webp,.pdf,.docx,text/plain,' + extensions;

// Re-encode locally to omit metadata and bound the size of the synchronous MCP result.
async function picture(file: File): Promise<CloudAttachment> {
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) throw Error('Could not prepare this image.');
        for (const edge of [1600, 1200, 900, 600]) {
            const ratio = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
            canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
            canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const data = canvas.toDataURL('image/jpeg', 0.88).split(',')[1];
            if (data && data.length <= MAX_IMAGE_BYTES * 4 / 3)
                return { name: file.name.replace(/\.[^.]+$/, '') + '.jpg', mimeType: 'image/jpeg', data };
        }
        throw Error('Choose a smaller image.');
    } finally {
        bitmap.close();
    }
}

export async function prepareFile(file: File, signal: AbortSignal): Promise<CloudAttachment> {
    if (!file.size || file.size > 20 * 1024 * 1024) throw Error('Choose a nonempty file up to 20 MB.');
    if (/^image\/(png|jpeg|webp)$/.test(file.type)) return picture(file);
    let data: string;
    let name = file.name;
    if (/\.(pdf|docx)$/i.test(name)) {
        const result = await extract(file, name, signal);
        if (!result.ok) throw Error(result.error);
        if (result.partial) throw Error('Some pages or images could not be read. Attach the relevant text or screenshots instead.');
        data = result.text;
        name += '.txt';
    } else {
        if (!file.type.startsWith('text/') && !extensions.split(',').some(ext => name.toLowerCase().endsWith(ext)))
            throw Error('Choose a PNG, JPEG, WebP, PDF, DOCX or text file.');
        if (file.size > MAX_DOWNLOAD_BYTES) throw Error('Choose a text file up to 512 KB.');
        data = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    }
    return attachment.parse({ name, mimeType: 'text/plain', data });
}

export function attachmentBlob(file: CloudAttachment | ReplyFile) {
    if ('dataBase64' in file)
        return new Blob([decodeBase64(file.dataBase64)], { type: previewType(file.mimeType) });
    return new Blob([file.mimeType === 'text/plain' ? file.data : decodeBase64(file.data)],
        { type: file.mimeType });
}
