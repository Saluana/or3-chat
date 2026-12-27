import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function recordCipher(secret: Buffer, issuer: string) {
    return {
        open(kind: string, payload: string) {
            const data = Buffer.from(payload, 'base64');
            const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
            cipher.setAAD(Buffer.from(issuer + ':' + kind));
            cipher.setAuthTag(data.subarray(12, 28));
            return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()) as unknown;
        },
        seal(kind: string, payload: unknown) {
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', secret, iv);
            cipher.setAAD(Buffer.from(issuer + ':' + kind));
            const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
        },
    };
}
