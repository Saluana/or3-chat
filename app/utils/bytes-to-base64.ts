export function bytesToBase64(bytes: Uint8Array): string {
    if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') {
        return bytes.toBase64();
    }

    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}
