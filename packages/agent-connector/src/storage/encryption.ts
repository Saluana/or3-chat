import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import {
    constants,
    closeSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/** Platforms can provide an OS-keychain backed key instead of the local file. */
export interface KeyStore {
    getKey(): Uint8Array;
}
export function prepareDirectory(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw Error('unsafe_data_directory');
    if (process.platform !== 'win32' && stat.mode & 0o077) throw Error('unsafe_data_directory');
}
export class LocalKeyStore implements KeyStore {
    #path: string;
    constructor(dir: string) {
        prepareDirectory(dir);
        this.#path = join(dir, 'owner.key');
    }
    getKey(): Uint8Array {
        try {
            const fd = openSync(this.#path, 'wx', 0o600);
            try {
                writeFileSync(fd, randomBytes(32));
                fsyncSync(fd);
            } catch (error) {
                // Another process may already use a complete key. Nobody can use an incomplete one.
                try {
                    if (fstatSync(fd).size !== 32) unlinkSync(this.#path);
                } catch {
                    /* The failed write is what matters. */
                }
                throw error;
            } finally {
                closeSync(fd);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw Error('key_unavailable');
        }
        const fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const stat = fstatSync(fd);
            if (
                !stat.isFile() ||
                stat.size !== 32 ||
                stat.nlink !== 1 ||
                (process.platform !== 'win32' && stat.mode & 0o077) ||
                (process.getuid && stat.uid !== process.getuid())
            )
                throw Error('unsafe_key');
            return readFileSync(fd);
        } finally {
            closeSync(fd);
        }
    }
}

/** AAD binds each encrypted JSON record to its owner, table and primary key. */
export class Envelope {
    #key: Buffer;
    constructor(provider: KeyStore) {
        this.#key = Buffer.from(provider.getKey());
    }
    /** Searchable equality indexes stay opaque even for low-entropy operations. */
    index(...values: string[]) {
        return createHmac('sha256', this.#key).update(JSON.stringify(values)).digest('hex');
    }
    encrypt(value: unknown, ...context: string[]): string {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
        cipher.setAAD(Buffer.from(JSON.stringify(context)));
        const bytes = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
    }
    decrypt<T>(payload: unknown, ...context: string[]): T {
        try {
            const bytes = Buffer.from(String(payload), 'base64');
            const cipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(0, 12));
            cipher.setAAD(Buffer.from(JSON.stringify(context)));
            cipher.setAuthTag(bytes.subarray(12, 28));
            return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')) as T;
        } catch {
            throw Error('private_record_unavailable');
        }
    }
    clear() {
        this.#key.fill(0);
    }
}
