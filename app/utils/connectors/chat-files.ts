import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import { createOrRefFile, getFileBlob, getFileMeta } from '~/db/files';
import { parseFileHashes } from '~/db/files-util';
import { MAX_CONNECTOR_UPLOAD_BYTES } from '~~/shared/chat/cloud-connectors';
import { decodeBase64, sha256Hash, type ConnectorImage } from './connector-result';

/** Files in a chat, newest first: the last file of the latest message is 1. */
async function chatFileHashes(db: Or3DB, threadId: string) {
    const messages = await db.messages.where('thread_id').equals(threadId).toArray();
    return messages.filter(message => !message.deleted && message.file_hashes)
        .sort((left, right) => right.index - left.index)
        .flatMap(message => parseFileHashes(message.file_hashes).reverse());
}

function captureChatFiles() {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    return { db, assertCurrent() {
        if (getDb() !== db || getWorkspaceGeneration() !== generation)
            throw new Error('The workspace changed while reading this chat file.');
    } };
}

export async function chatFileDetails(threadId: string, position = 1, scope = captureChatFiles()) {
    const hash = (await chatFileHashes(scope.db, threadId))[position - 1];
    scope.assertCurrent();
    if (!hash) return;
    const meta = await getFileMeta(hash, scope.db);
    scope.assertCurrent();
    return meta && !meta.deleted ? { hash, name: meta.name, mime: meta.mime_type, size: meta.size_bytes } : undefined;
}

function toBase64(bytes: Uint8Array) {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return btoa(binary);
}

/** Read the chat file a connector upload names, ready to send. */
export async function readChatFile(threadId: string, position = 1) {
    const scope = captureChatFiles();
    const details = await chatFileDetails(threadId, position, scope);
    if (!details) throw new Error(position === 1 ? 'There is no file in this chat to send.' : `This chat has no file number ${position}.`);
    if (details.size > MAX_CONNECTOR_UPLOAD_BYTES) throw new Error(`This file exceeds the connector upload limit of ${MAX_CONNECTOR_UPLOAD_BYTES / (1024 * 1024)} MiB.`);
    const blob = await getFileBlob(details.hash, scope.db);
    scope.assertCurrent();
    if (!blob) throw new Error('This file isn’t available on this device.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength > MAX_CONNECTOR_UPLOAD_BYTES) throw new Error(`This file exceeds the connector upload limit of ${MAX_CONNECTOR_UPLOAD_BYTES / (1024 * 1024)} MiB.`);
    const sha256 = await sha256Hash(bytes);
    scope.assertCurrent();
    return { ...details, sha256, data: toBase64(bytes) };
}

/** Save images a connector returned so its tool card can show them. A failed save only hides that image. */
export async function saveConnectorImages(images: readonly (ConnectorImage & { data: string })[] | undefined,
    assertCurrent: () => void) {
    for (const image of images ?? []) {
        const bytes = decodeBase64(image.data);
        if (!bytes) continue;
        const extension = image.mime.slice(6).replace('jpeg', 'jpg');
        try {
            await createOrRefFile(new Blob([bytes], { type: image.mime }), `${image.title || 'Connector image'}.${extension}`, { assertCurrent });
        } catch { /* The card reports images it can't find. */ }
    }
}
