/** Numbers both ends must agree on. Changing one that travels needs a new protocol version. */

/** The largest message a provider has to carry. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/**
 * The largest frame handed to the secure channel. A Noise message is at most 65,535 bytes
 * including its 16-byte tag, so frames stay well below that and below MAX_MESSAGE_BYTES.
 */
export const MAX_FRAME_BYTES = 60 * 1024;
/** Same limit as today's local message posts: 5 MB of files, as base64, plus the text. */
export const MAX_BODY_BYTES = 7 * 1024 * 1024;
/** Answers can be larger than requests: one chat can hold up to 10 MB of recovered pictures. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Encoded as JSON. */
export const MAX_ROUTE_BYTES = 1024;
/** Requests one connection may have open at the same time. */
export const MAX_OPEN_REQUESTS = 32;
export const MAX_CONNECTIONS_PER_DEVICE = 8;

/** Counted from the last send, on the connector's clock. */
export const UNLOCK_MINUTES = [15, 30, 60, 360, 720, 1440] as const;
export type UnlockMinutes = (typeof UNLOCK_MINUTES)[number];
export const isUnlockMinutes = (value: unknown): value is UnlockMinutes => UNLOCK_MINUTES.some(minutes => minutes === value);
export const UNLOCK_MS = UNLOCK_MINUTES[0] * 60_000;
/** Wrong PINs in a row before the device is blocked. The connector counts them on disk. */
export const PIN_TRIES = 5;
export const PIN_LENGTH = 6;
export const LINK_CONFIRM_MS = 5 * 60_000;
export const LINK_OFFER_MS = 2 * 60_000;
export const CHALLENGE_MS = 60_000;
/** Nothing arrived for this long: treat the connection as lost. Either end pings at a third of it. */
export const SILENCE_MS = 45_000;
/** Wait before each try. The last one repeats. A visible page or a returning network skips the wait. */
export const RECONNECT_MS: readonly number[] = [0, 1_000, 2_000, 5_000, 10_000, 30_000];
