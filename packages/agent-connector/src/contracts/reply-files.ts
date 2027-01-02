/** Only native media types can be opened inline. Other content is downloaded as bytes. */
const extensions = new Map(Object.entries({
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
    'audio/webm': 'webm', 'audio/flac': 'flac', 'audio/aac': 'aac',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv',
    'application/pdf': 'pdf',
    'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'application/json': 'json',
    'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
    'application/gzip': 'gz', 'application/x-tar': 'tar',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}));
const types = new Map([...extensions].map(([mime, ext]) => [ext, mime]));
types.set('jpeg', 'image/jpeg');
types.set('zip', 'application/zip');
const binaryType = 'application/octet-stream';
export const replyExtension = (type: string) => extensions.get(type) ?? 'bin';
export function replyMime(name: string, provided?: string) {
    const type = provided?.split(';')[0]?.trim().toLowerCase();
    if (type && type !== binaryType)
        return extensions.has(type) ? type : binaryType;
    return types.get(name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? '') ?? binaryType;
}
export function previewType(type: string) {
    // Channel agents may also use other native audio/video codecs. Never
    // open active documents or SVG as a page under the chat's origin.
    return /^(image\/(png|jpeg|webp|gif)|(audio|video)\/[\w.+-]+)$/.test(type) ? type : binaryType;
}
export function validReplyName(name: string) {
    return !!name && name.length <= 200 && !/[\p{Cc}\p{Cf}/\\:*?"<>|]/u.test(name) &&
        !/^[. ]|[. ]$/.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name);
}
