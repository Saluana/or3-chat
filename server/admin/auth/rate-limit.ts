import { createError, setResponseHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import {
    getClientIp as getProxyAwareClientIp,
    normalizeProxyTrustConfig,
} from '../../utils/net/request-identity';

/**
 * Rate limiting for admin login attempts.
 * Uses in-memory storage with sliding window (15 minutes).
 * 5 attempts per IP + username combination.
 * 
 * Storage is cleared on server restart (acceptable for simplicity).
 * Includes periodic cleanup to prevent memory growth.
 */

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ATTEMPTS = 5;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_STORE_SIZE = 10000; // Bound memory usage - evict oldest when full

function isRateLimitDisabled(): boolean {
    return process.env.DISABLE_RATE_LIMIT === '1';
}

interface RateLimitEntry {
    count: number;
    windowStart: number;
}

// In-memory storage: Map<key, RateLimitEntry>
const rateLimitStore = new Map<string, RateLimitEntry>();
let nextCleanupAt = 0;

function pruneExpired(now: number): void {
    if (now < nextCleanupAt) return;
    nextCleanupAt = now + CLEANUP_INTERVAL_MS;
    for (const [key, entry] of rateLimitStore) {
        if (now - entry.windowStart > WINDOW_MS) {
            rateLimitStore.delete(key);
        }
    }
}

function makeRoomFor(key: string): void {
    if (rateLimitStore.size < MAX_STORE_SIZE || rateLimitStore.has(key)) return;
    const oldestKey = rateLimitStore.keys().next().value as string | undefined;
    if (oldestKey) rateLimitStore.delete(oldestKey);
}

/**
 * Generate the rate limit key from IP and username.
 */
function getRateLimitKey(ip: string, username: string): string {
    return `admin-login:${ip}:${username}`;
}

/** Atomically reserve admission before any asynchronous work. */
function reserveAdminAttempt(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    if (isRateLimitDisabled()) return { allowed: true, remaining: limit, resetAt: now + windowMs };
    pruneExpired(now);
    let entry = rateLimitStore.get(key);
    if (!entry || now - entry.windowStart > windowMs) {
        makeRoomFor(key);
        entry = { count: 0, windowStart: now };
        rateLimitStore.set(key, entry);
    }

    const resetAt = entry.windowStart + windowMs;
    if (entry.count >= limit) return { allowed: false, remaining: 0, resetAt };
    entry.count++;
    return { allowed: true, remaining: limit - entry.count, resetAt };
}

export function checkRateLimit(ip: string, username: string) {
    return reserveAdminAttempt(getRateLimitKey(ip, username), MAX_ATTEMPTS, WINDOW_MS);
}

/**
 * Clear rate limit entry for a successful login.
 * @param ip - Client IP address
 * @param username - Username being attempted
 */
export function clearRateLimit(ip: string, username: string): void {
    const key = getRateLimitKey(ip, username);
    rateLimitStore.delete(key);
}

/**
 * Wrong current passwords on a signed-in password change. One budget per account,
 * so another session or address does not buy more guesses.
 */
export function checkPasswordChangeRateLimit(username: string) {
    return reserveAdminAttempt(`admin-password-change:${username}`, MAX_ATTEMPTS, WINDOW_MS);
}

export function clearPasswordChangeRateLimit(username: string): void {
    rateLimitStore.delete(`admin-password-change:${username}`);
}

/**
 * Get client IP from H3 event.
 * Falls back to 'unknown' if cannot be determined.
 */
export function getClientIp(event: H3Event): string {
    const config = useRuntimeConfig(event);
    const proxyConfig = normalizeProxyTrustConfig(config.security.proxy);
    return getProxyAwareClientIp(event, proxyConfig) ?? 'unknown';
}

/** Generic admin operations share a per-IP, per-category one-minute budget. */
export function checkGenericRateLimit(ip: string, category: string) {
    return reserveAdminAttempt(`${category}:${ip}`, 20, 60_000);
}

/** Enforce the standard per-IP admin API budget and response shape. */
export function enforceGenericAdminRateLimit(
    event: H3Event,
    category = 'admin-api',
): void {
    const result = checkGenericRateLimit(getClientIp(event), category);
    if (result.allowed) return;
    const retryAfterSeconds = Math.max(
        1,
        Math.ceil((result.resetAt - Date.now()) / 1000),
    );
    setResponseHeader(event, 'Retry-After', retryAfterSeconds);
    throw createError({
        statusCode: 429,
        statusMessage: 'Too many requests',
    });
}
