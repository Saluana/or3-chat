import {
    PORTABLE_FILE_CHUNK, PORTABLE_FILE_METHODS as methods,
    acceptsPortableFile, decodePortableFileChunk, encodePortableFileChunk,
    portableFileBatch, portableFileMetadata, type PortableFileOperation,
} from '@or3/plugin-sdk';

export type PortableFileRequest = (
    method: string, params: Record<string, unknown>
) => Promise<unknown>;

export async function withPortableFileTransfer<T>(
    request: PortableFileRequest,
    source: 'local' | 'workspace' | 'chat',
    files: readonly File[],
    operation: PortableFileOperation,
    consume: (id: string) => Promise<T>,
    assertCurrent: () => void,
    discard: (id: string) => Promise<unknown>,
): Promise<T> {
    const metadata = portableFileBatch(
        files.map(file => ({ name: file.name, mimeType: file.type, size: file.size })),
        operation.multiple,
    );
    if (!metadata.every(file => acceptsPortableFile(operation, file))) {
        throw new Error(`Choose supported files (${operation.accept.join(', ')}).`);
    }
    const id = crypto.randomUUID();
    const send = async (method: string, params: Record<string, unknown>) => {
        assertCurrent();
        if (await request(method, { id, ...params }) !== true) throw new Error('The tool did not accept the file transfer.');
    };
    try {
        await send(methods.begin, { source, metadata });
        for (const [index, file] of files.entries()) {
            for (let offset = 0; offset < file.size; offset += PORTABLE_FILE_CHUNK) {
                assertCurrent();
                const part = await file.slice(offset, offset + PORTABLE_FILE_CHUNK).arrayBuffer();
                await send(methods.chunk, { index, offset, data: encodePortableFileChunk(new Uint8Array(part)) });
            }
        }
        assertCurrent();
        return await consume(id);
    } catch (error) {
        // A refused or timed-out transfer may still have a partial buffer.
        void discard(id).catch(() => {});
        throw error;
    }
}

export async function readPortableFileExport(request: PortableFileRequest, id: string, assertCurrent: () => void): Promise<File> {
    assertCurrent();
    const { name, mimeType, size } = portableFileMetadata(await request(methods.export, { id }));
    const parts: BlobPart[] = [];
    for (let offset = 0; offset < size; offset += PORTABLE_FILE_CHUNK) {
        assertCurrent();
        const data = await request(methods.export, { id, offset });
        parts.push(decodePortableFileChunk(data, Math.min(PORTABLE_FILE_CHUNK, size - offset)));
    }
    assertCurrent();
    return new File(parts, name, { type: mimeType });
}
