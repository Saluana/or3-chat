import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../../contracts/index.ts';
import { replyExtension, replyMime, validReplyName } from '../../contracts/reply-files.ts';
import type { MediaFile } from '../types.ts';

const limit = 10 * 1024 * 1024;
function filename(source: Record<string, unknown>, block: Record<string, unknown>) {
    const parameter = typeof source.mimeType === 'string'
        ? /;\s*(?:file)?name\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(source.mimeType) : null;
    let leaf: string | undefined;
    if (typeof source.uri === 'string' && !/^data:/i.test(source.uri)) {
        try {
            const path = new URL(source.uri).pathname;
            if (path.includes('/')) leaf = decodeURIComponent(path.split('/').at(-1)!);
        } catch { /* A malformed URI is never needed to read embedded bytes. */ }
    }
    for (const candidate of [source.name, block.name, parameter?.[1], parameter?.[2], leaf]) {
        if (typeof candidate === 'string' && validReplyName(candidate.trim())) return candidate.trim();
    }
}

/** Accept embedded bytes only. A URI in agent output is never permission to fetch it. */
export function collectMedia(files: MediaFile[], block: unknown) {
    if (!isRecord(block) || files.length >= 16) return;
    const resource = block.type === 'resource' && isRecord(block.resource) ? block.resource : undefined;
    if (!resource && block.type !== 'image' && block.type !== 'audio' && block.type !== 'video') return;
    const source = resource ?? block;
    const supplied = filename(source, block);
    const mimeType = replyMime(supplied ?? '', typeof source.mimeType === 'string' ? source.mimeType : undefined);
    const kind = mimeType.startsWith('image/') ? 'image' : 'attachment';
    const name = supplied ?? `${kind}-${files.length + 1}.${replyExtension(mimeType)}`;
    const data = resource ? resource.blob ?? (typeof resource.text === 'string'
        ? Buffer.from(resource.text).toString('base64') : undefined) : block.data;
    if (typeof data !== 'string' || !data || data.length > Math.ceil(limit / 3) * 4) return;
    if (files.some(file => file.dataBase64 === data && (!supplied || file.name === supplied))) return;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length + files.reduce((total, file) => total + file.sizeBytes, 0) > limit ||
        bytes.toString('base64') !== data) return;
    files.push({ name, mimeType, sizeBytes: bytes.length, dataBase64: data });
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
