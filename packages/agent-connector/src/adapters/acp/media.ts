import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../../contracts/index.ts';
import type { MediaFile } from '../types.ts';

const limit = 10 * 1024 * 1024;
const extensions = new Map(Object.entries({
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf',
    'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'application/json': 'json',
}));

/** Accept embedded bytes only. A URI in agent output is never permission to fetch it. */
export function collectMedia(files: MediaFile[], block: unknown) {
    if (!isRecord(block) || files.length >= 16) return;
    const resource = block.type === 'resource' && isRecord(block.resource) ? block.resource : undefined;
    if (!resource && block.type !== 'image' && block.type !== 'audio' && block.type !== 'video') return;
    const source = resource ?? block;
    const mimeType = typeof source.mimeType === 'string' ? source.mimeType.split(';')[0].trim().toLowerCase() : '';
    const extension = extensions.get(mimeType);
    if (!extension) return;
    const data = resource ? resource.blob ?? (typeof resource.text === 'string'
        ? Buffer.from(resource.text).toString('base64') : undefined) : block.data;
    if (typeof data !== 'string' || !data || data.length > Math.ceil(limit / 3) * 4) return;
    if (files.some(file => file.dataBase64 === data)) return;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length + files.reduce((total, file) => total + file.sizeBytes, 0) > limit ||
        bytes.toString('base64') !== data) return;
    const kind = mimeType.startsWith('image/') ? 'image' : 'attachment';
    files.push({
        name: `${kind}-${files.length + 1}.${extension}`,
        mimeType, sizeBytes: bytes.length, dataBase64: data,
    });
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const sessionKey = new RegExp('^' + uuid + '$', 'i');
const generationKey = new RegExp('^exec-' + uuid + '$', 'i');

/** Older Codex replies retained only the session and tool identifiers. Never
 * follow a supplied savedPath, symlink or a link to an unrelated file. */
export function codexImage(home: string, session: string, callId: string): MediaFile | undefined {
    if (!sessionKey.test(session) || !generationKey.test(callId)) return;
    let fd: number | undefined;
    try {
        const path = join(realpathSync(home), 'generated_images', session, callId + '.png');
        if (realpathSync(path) !== path) return;
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < 8 || stat.size > limit) return;
        const bytes = Buffer.alloc(stat.size);
        if (readSync(fd, bytes) !== stat.size || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return;
        return { name: 'generated-image.png', mimeType: 'image/png', sizeBytes: stat.size, dataBase64: bytes.toString('base64') };
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
