// Only local hosts write artwork. Never forward a recipe or an arbitrary URL to a device.
export function birdRecipe(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 8192) return false;
    try {
        const r = JSON.parse(value) as { version?: unknown; pose?: unknown; config?: unknown } | null;
        return r?.version === 1 && r.pose === 'portrait' && !!r.config && typeof r.config === 'object' &&
            !Array.isArray(r.config) && Object.values(r.config).every(item =>
                typeof item === 'number' || typeof item === 'boolean' || typeof item === 'string');
    } catch {
        return false;
    }
}

export function birdImage(value: unknown, frames: 2 | 41): value is string {
    if (typeof value !== 'string' || value.length > frames * 65536) return false;
    const data = /^data:image\/(webp|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!data) return false;
    const bytes = Buffer.from(data[2], 'base64');
    if (bytes.length < 30) return false;
    if (data[1] === 'png') {
        return bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.toString('ascii', 12, 16) === 'IHDR' &&
            bytes.readUInt32BE(16) === frames * 96 && bytes.readUInt32BE(20) === 96;
    }
    return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 16) === 'WEBPVP8X' &&
        !(bytes[20] & 2) && bytes.readUIntLE(24, 3) === frames * 96 - 1 && bytes.readUIntLE(27, 3) === 95;
}
