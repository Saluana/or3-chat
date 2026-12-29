/** User-mediated file transfers over bounded portable host-to-worker requests. */
export const PORTABLE_FILES_FEATURE = 'or3-portable-files-v1';
export const PORTABLE_FILE_GRANTS = {
    local: 'files.import.local',
    workspace: 'files.read.workspace',
    download: 'files.export.local',
    save: 'files.export.workspace',
} as const;
export const PORTABLE_FILE_METHODS = {
    begin: 'runtime.files.begin',
    chunk: 'runtime.files.chunk',
    discard: 'runtime.files.discard',
    select: 'runtime.files.select',
    export: 'runtime.files.export',
} as const;

export const PORTABLE_FILE_LIMIT = 20 * 1024 * 1024;
export const PORTABLE_FILE_COUNT = 10;
// Allow for base64 and the frame guard’s conservative UTF-8 estimate.
export const PORTABLE_FILE_CHUNK = 48 * 1024;

export interface PortableFileOperation {
    readonly accept: readonly string[];
    readonly multiple: boolean;
}
export interface PortableFileMetadata {
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
}

const MIME = /^[a-z0-9][a-z0-9.+_-]{0,63}\/[a-z0-9][a-z0-9.+_-]{0,63}$/u;
export function portableFileOperation(raw: unknown): PortableFileOperation {
    const value = raw as Partial<PortableFileOperation> | null;
    if (!value || typeof value.multiple !== 'boolean' || !Array.isArray(value.accept)
        || value.accept.length === 0 || value.accept.length > 32) {
        throw new Error('Declare accepted file types and whether multiple files are allowed.');
    }
    const accept = value.accept.map((entry: unknown) => {
        if (typeof entry !== 'string' || entry.length > 100) throw new Error('Invalid accepted file type.');
        const token = entry.trim().toLowerCase();
        if (!/^\.[a-z0-9][a-z0-9.-]{0,31}$/u.test(token)
            && !/^(image|audio|video)\/\*$/u.test(token) && !MIME.test(token)) {
            throw new Error('Use MIME types, media wildcards, or dotted file extensions.');
        }
        return token;
    });
    return { accept, multiple: value.multiple };
}

export function acceptsPortableFile(operation: PortableFileOperation, file: Pick<PortableFileMetadata, 'name' | 'mimeType'>): boolean {
    const name = file.name.toLowerCase();
    const mime = file.mimeType.toLowerCase();
    return operation.accept.some(token => token.startsWith('.') ? name.endsWith(token)
        : token.endsWith('/*') ? mime.startsWith(token.slice(0, -1)) : mime === token);
}

/** Normalize a suggested filename to a leaf name and keep the MIME type inert. */
export function portableFileMetadata(raw: unknown): PortableFileMetadata {
    const file = raw as Partial<PortableFileMetadata> | null;
    if (!file || typeof file.name !== 'string' || file.name.length > 512
        || !Number.isSafeInteger(file.size) || file.size! < 1 || file.size! > PORTABLE_FILE_LIMIT) {
        throw new Error('Each file must have a name and contain 1 byte to 20 MiB.');
    }
    let name = file.name.replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/gu, '_').trim();
    if (name.length > 240) {
        // Transfers check the normalized name against the dotted accept tokens.
        const extension = name.match(/\.[a-z0-9][a-z0-9.-]{0,31}$/iu)?.[0] ?? '';
        name = name.slice(0, 240 - extension.length).replace(/[\uD800-\uDBFF]$/u, '') + extension;
    }
    if (!name || /^\.+$/u.test(name)) throw new Error('The file name is invalid.');
    const mime = typeof file.mimeType === 'string' ? file.mimeType.toLowerCase() : '';
    return { name, mimeType: MIME.test(mime) ? mime : 'application/octet-stream', size: file.size! };
}

export function portableFileBatch(raw: unknown, multiple = true): PortableFileMetadata[] {
    const limit = multiple ? PORTABLE_FILE_COUNT : 1;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > limit) {
        throw new Error(limit === 1 ? 'Select one file.' : `Select between 1 and ${limit} files.`);
    }
    const files = raw.map(portableFileMetadata);
    if (files.reduce((total, file) => total + file.size, 0) > PORTABLE_FILE_LIMIT) {
        throw new Error('Selected files exceed 20 MiB in total. Choose fewer or smaller files.');
    }
    return files;
}

export function encodePortableFileChunk(bytes: Uint8Array): string {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
}

export function decodePortableFileChunk(data: unknown, expected: number): Uint8Array<ArrayBuffer> {
    if (typeof data !== 'string' || !Number.isInteger(expected) || expected < 1
        || expected > PORTABLE_FILE_CHUNK || data.length !== 4 * Math.ceil(expected / 3)) {
        throw new Error('Invalid file transfer chunk size.');
    }
    const decoded = atob(data);
    if (decoded.length !== expected) throw new Error('Incomplete file transfer chunk.');
    return Uint8Array.from(decoded, character => character.charCodeAt(0));
}
