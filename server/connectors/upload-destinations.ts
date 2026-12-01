import { createHash } from 'node:crypto';
import { createError } from 'h3';
import { connectorUrl } from './destination';
import type { openSettings } from './store';

/**
 * A chat file may only go to an HTTPS address that the same connector returned
 * in the same chat. Each address works once and only for a short time. Only
 * hashes are kept, because upload addresses usually carry their own credential.
 */
type Settings = ReturnType<typeof openSettings>;
type Destination = { threadId: string; address: string; expiresAt: number };

const lifetime = 15 * 60_000;
const maxDestinations = 20;
const maxPerReply = 10;
const key = (connectorId: string, userId: string) => `chat.connectors.uploads.${connectorId}.${userId}`;

function fingerprint(value: string) {
    try {
        // Prose often ends a link with punctuation the model leaves out. The destination rules match the upload's.
        const url = connectorUrl(value.replace(/[.,;:!?)\]}]+$/, ''), undefined, true);
        return createHash('sha256').update(url.href).digest('base64url');
    } catch { return; }
}

function addresses(value: unknown, found: Set<string>, depth = 0) {
    if (found.size >= maxPerReply || depth > 12) return;
    // Inline file data never holds an address worth scanning.
    if (typeof value === 'string' && value.length <= 100_000) {
        for (const [match] of value.matchAll(/https?:\/\/[^\s"'<>\\`]+/g)) {
            const address = fingerprint(match);
            if (address) found.add(address);
            if (found.size >= maxPerReply) return;
        }
    } else if (value && typeof value === 'object') {
        for (const item of Array.isArray(value) ? value : Object.values(value)) addresses(item, found, depth + 1);
    }
}

export async function recordUploadDestinations(settings: Settings, userId: string, connectorId: string,
    threadId: string, reply: unknown) {
    const found = new Set<string>();
    addresses(reply, found);
    if (!found.size) return;
    const now = Date.now();
    const current = await settings.read<Destination[]>(key(connectorId, userId), []);
    const fresh = [...found].map(address => ({ threadId, address, expiresAt: now + lifetime }));
    const kept = current.value.filter(item => item.expiresAt > now &&
        !(item.threadId === threadId && found.has(item.address)));
    await settings.write(key(connectorId, userId), current.raw, [...kept, ...fresh].slice(-maxDestinations));
}

/** Check, and when `use` is set consume, an upload address before any file leaves the app. */
export async function claimUploadDestination(settings: Settings, userId: string, connectorId: string,
    threadId: string, url: string, use: boolean) {
    const now = Date.now();
    const address = fingerprint(url);
    const current = await settings.read<Destination[]>(key(connectorId, userId), []);
    const match = current.value.find(item => item.threadId === threadId && item.address === address && item.expiresAt > now);
    if (!match) throw createError({ statusCode: 400,
        statusMessage: 'Send files only to an upload address this connector returned in this chat in the last 15 minutes. Ask it for a new one.' });
    if (use) await settings.write(key(connectorId, userId), current.raw,
        current.value.filter(item => item !== match && item.expiresAt > now));
}
