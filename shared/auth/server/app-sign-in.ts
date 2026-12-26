/**
 * Server only. The one-time codes that carry a sign-in from the browser to OR3's Mac app.
 *
 * The app keeps a secret and sends only its fingerprint. A signed-in person's own browser asks for a
 * code tied to that fingerprint, and the app trades both for a session. A code works once, for a minute,
 * and is kept here only as a hash, in memory. One OR3 server process, as for link offers.
 */
import { createHash, randomBytes } from 'node:crypto';

export const APP_CODE_MS = 60_000;
const MAX_PER_ACCOUNT = 3;
const MAX_CODES = 5_000;

export interface AppSignInPerson {
    provider: string;
    providerUserId: string;
    userId: string;
    /** The server's address the person agreed at. Another name for the same server needs its own yes. */
    origin: string;
    /** The provider's own mark for "still allowed as before". A changed password changes it. */
    version?: string | null;
}
interface Entry { person: AppSignInPerson; challenge: string; expiresAt: number }

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
export const isAppSecret = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{43}$/.test(value);

export function createAppSignInCodes() {
    const entries = new Map<string, Entry>();
    const same = (a: AppSignInPerson, b: AppSignInPerson) => a.provider === b.provider && a.providerUserId === b.providerUserId;
    return {
        /** Null when too many people are doing this at once. */
        issue(person: AppSignInPerson, challenge: string, now: number): string | null {
            for (const [key, { expiresAt }] of entries) if (expiresAt <= now) entries.delete(key);
            const mine = [...entries].filter(([, entry]) => same(entry.person, person));
            for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_PER_ACCOUNT + 1))) entries.delete(key);
            if (entries.size >= MAX_CODES) return null;
            const code = randomBytes(32).toString('base64url');
            entries.set(sha256(code), { person, challenge, expiresAt: now + APP_CODE_MS });
            return code;
        },
        /** Whatever comes of it, the code is used up. */
        redeem(code: string, verifier: string, now: number): AppSignInPerson | null {
            const key = sha256(code);
            const entry = entries.get(key);
            entries.delete(key);
            return entry && entry.expiresAt > now && entry.challenge === sha256(verifier) ? entry.person : null;
        },
        clear: () => entries.clear(),
    };
}
export const appSignInCodes = createAppSignInCodes();
