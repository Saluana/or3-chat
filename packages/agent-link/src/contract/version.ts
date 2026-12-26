/**
 * The version rule.
 *
 * - One whole number covers everything that crosses the secure channel: the handshakes, the
 *   linking steps and the frames. What a request's body contains is not part of it.
 * - Frames are checked exactly, so a new field or a new frame is a new version. There are no
 *   optional extras that an older end would silently skip.
 * - The version and the provider name go into the handshake as its prologue. If anyone changes
 *   either on the way, the handshake fails, so neither can be downgraded unnoticed.
 * - The web app updates before people update their Mac, so the app keeps speaking every version
 *   in use. The connector speaks only its own newest versions and refuses the rest.
 */
import type { ProviderId } from './provider.ts';

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_VERSIONS: readonly number[] = [PROTOCOL_VERSION];

/** Both ends build this themselves. It is never read from a message. */
export function handshakePrologue(purpose: 'link' | 'connect', provider: ProviderId, version = PROTOCOL_VERSION) {
    return new TextEncoder().encode(`or3-agent-link/${version}/${purpose}/${provider}`);
}
