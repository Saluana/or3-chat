/**
 * @module server/utils/sync/rate-limiter
 *
 * Purpose:
 * In-memory sliding window rate limits for sync, storage, and auth requests.
 * This module protects SSR endpoints from sustained abuse while allowing
 * normal usage patterns.
 *
 * Responsibilities:
 * - Provide per-subject limits for known operations.
 * - Track recent request timestamps in a sliding window.
 * - Expose stats and reset helpers for tests and diagnostics.
 *
 * Non-Goals:
 * - Distributed or persistent rate limiting.
 * - Per-route policy selection beyond the provided operation keys.
 *
 * Constraints:
 * - In-memory and resets on server restart.
 * - LRU cache bounds memory usage.
 */

import { useRuntimeConfig } from '#imports';

import type {
    RateLimitConfig,
    RateLimitResult,
} from '../rate-limit/types';
import { createSlidingWindowRateLimiter } from '../rate-limit/sliding-window';

/**
 * Purpose:
 * Rate limits for sync operations, tuned for chat editor usage patterns.
 */
export const SYNC_RATE_LIMITS: Record<string, RateLimitConfig> = {
    // Push: 200 ops per minute
    'sync:push': { windowMs: 60_000, maxRequests: 200 },
    // Pull: 120 requests per minute
    'sync:pull': { windowMs: 60_000, maxRequests: 120 },
    // Snapshot pages: same read budget as incremental pulls
    'sync:snapshot': { windowMs: 60_000, maxRequests: 120 },
    // Cursor updates: 60 requests per minute
    'sync:cursor': { windowMs: 60_000, maxRequests: 60 },
    // GC operations: 10 requests per minute (low limit for admin-only operations)
    'sync:gc': { windowMs: 60_000, maxRequests: 10 },
} as const;

/**
 * Purpose:
 * Rate limits for storage operations.
 */
export const STORAGE_RATE_LIMITS: Record<string, RateLimitConfig> = {
    'storage:delete': { windowMs: 60_000, maxRequests: 50 },
    'storage:upload': { windowMs: 60_000, maxRequests: 50 },
    'storage:download': { windowMs: 60_000, maxRequests: 100 },
    // Storage commit: 30 per minute per user
    'storage:commit': { windowMs: 60_000, maxRequests: 30 },
    'workspace:create': { windowMs: 60_000, maxRequests: 10 },
    'workspace:template:view': { windowMs: 60_000, maxRequests: 30 },
    'workspace:home:write': { windowMs: 60_000, maxRequests: 20 },
    'workspace:home:source': { windowMs: 60_000, maxRequests: 20 },
    'workspace:home:media': { windowMs: 60_000, maxRequests: 300 },
};

/**
 * Purpose:
 * Rate limits for auth session discovery.
 */
export const AUTH_RATE_LIMITS: Record<string, RateLimitConfig> = {
    // Shared across short-code links, signup preflight, and session provisioning.
    'auth:invite': { windowMs: 60_000, maxRequests: 20 },
    // Anonymous session checks retain the per-IP budget.
    'auth:session': { windowMs: 60_000, maxRequests: 60 },
    // Bound provider verification work without a tight shared Wi-Fi budget.
    'auth:session:verify': { windowMs: 60_000, maxRequests: 600 },
    'auth:session:account': { windowMs: 60_000, maxRequests: 60 },
};

/**
 * Purpose:
 * Rate limits for workflow background execution endpoints.
 */
export const WORKFLOW_RATE_LIMITS: Record<string, RateLimitConfig> = {
    // Background workflow starts: 30 per minute per user
    'workflow:background': { windowMs: 60_000, maxRequests: 30 },
    // HITL responses: 120 per minute per user
    'workflow:hitl': { windowMs: 60_000, maxRequests: 120 },
};

export const CHAT_TOOL_RATE_LIMITS: Record<string, RateLimitConfig> = {
    'chat-tool:claim': { windowMs: 60_000, maxRequests: 240 },
    'chat-tool:result': { windowMs: 60_000, maxRequests: 240 },
};

/**
 * Purpose:
 * Combined lookup table for all known rate limit operations.
 */
export const ALL_RATE_LIMITS = {
    ...SYNC_RATE_LIMITS,
    ...STORAGE_RATE_LIMITS,
    ...AUTH_RATE_LIMITS,
    ...WORKFLOW_RATE_LIMITS,
    ...CHAT_TOOL_RATE_LIMITS,
};

function getRateLimitConfig(operation: string): RateLimitConfig | null {
    const base =
        ALL_RATE_LIMITS[operation as keyof typeof ALL_RATE_LIMITS] ?? null;
    if (!base) {
        return null;
    }

    try {
        const runtimeConfig = useRuntimeConfig();
        const limits = runtimeConfig.limits as
            | {
                  operationRateLimits?: Record<
                      string,
                      { windowMs?: number; maxRequests?: number }
                  >;
              }
            | undefined;
        const override = limits?.operationRateLimits?.[operation];
        if (!override || typeof override !== 'object') {
            return base;
        }

        const windowMs =
            typeof override.windowMs === 'number' &&
            Number.isFinite(override.windowMs) &&
            override.windowMs > 0
                ? Math.floor(override.windowMs)
                : base.windowMs;
        const maxRequests =
            typeof override.maxRequests === 'number' &&
            Number.isFinite(override.maxRequests) &&
            override.maxRequests > 0
                ? Math.floor(override.maxRequests)
                : base.maxRequests;

        return { windowMs, maxRequests };
    } catch {
        return base;
    }
}

/** Maximum age for entries before cleanup (10 minutes). */
const MAX_ENTRY_AGE_MS = 10 * 60 * 1000;

function isRateLimitingDisabled(): boolean {
    // Only allow rate limit bypass in development
    return process.env.NODE_ENV !== 'production' && process.env.DISABLE_RATE_LIMIT === '1';
}

/**
 * Rate limit store using LRU cache to prevent unbounded growth.
 */
const rateLimitStore = createSlidingWindowRateLimiter({
    maxEntries: 10_000,
    entryTtlMs: MAX_ENTRY_AGE_MS,
});

/**
 * Purpose:
 * Build a cache key from a subject identifier and operation.
 */
function getRateLimitKey(subjectKey: string, operation: string): string {
    return `${subjectKey}:${operation}`;
}

/**
 * Purpose:
 * Check whether a request is allowed under the configured limits.
 *
 * Behavior:
 * - Does not record the request. Call `recordSyncRequest` after success.
 * - Unknown operations are allowed by default.
 *
 * Constraints:
 * - Sliding window is computed in-process only.
 */
export function checkSyncRateLimit(subjectKey: string, operation: string): RateLimitResult {
    return admitRequest(subjectKey, operation, false);
}

/** Reserve a slot before any asynchronous policy or provider work. */
export function checkAndRecordSyncRateLimit(subjectKey: string, operation: string): RateLimitResult {
    return admitRequest(subjectKey, operation, true);
}

function admitRequest(subjectKey: string, operation: string, record: boolean): RateLimitResult {
    if (isRateLimitingDisabled()) {
        return { allowed: true, remaining: Infinity };
    }

    const config = getRateLimitConfig(operation);
    if (!config) {
        // Unknown operation - allow by default
        return { allowed: true, remaining: Infinity };
    }

    const key = getRateLimitKey(subjectKey, operation);
    return record ? rateLimitStore.checkAndRecord(key, config) : rateLimitStore.check(key, config);
}

/**
 * Purpose:
 * Record a request for a subject and operation.
 *
 * Behavior:
 * - Adds a timestamp to the sliding window.
 * - Prunes timestamps outside the current window.
 *
 * Constraints:
 * - Call only after a request is allowed.
 */
export function recordSyncRequest(subjectKey: string, operation: string): void {
    const config = getRateLimitConfig(operation);
    if (!config) {
        return;
    }

    rateLimitStore.record(getRateLimitKey(subjectKey, operation), config);
}

/**
 * Purpose:
 * Reset rate limit entries for a subject or all subjects.
 *
 * Behavior:
 * - When `subjectKey` is provided, clears known operations for that subject.
 * - When omitted, clears the entire cache.
 */
export function resetSyncRateLimits(subjectKey?: string): void {
    if (subjectKey) {
        for (const operation of Object.keys(ALL_RATE_LIMITS)) {
            rateLimitStore.clear(getRateLimitKey(subjectKey, operation));
        }
    } else {
        rateLimitStore.clear();
    }
}

/**
 * Purpose:
 * Retrieve rate limit stats for diagnostics or headers.
 *
 * Behavior:
 * - Returns `null` when the operation is unknown.
 */
export function getSyncRateLimitStats(
    subjectKey: string,
    operation: string
): { limit: number; remaining: number; resetMs: number } | null {
    const config = getRateLimitConfig(operation);
    if (!config) {
        return null;
    }

    const result = checkSyncRateLimit(subjectKey, operation);
    return {
        limit: config.maxRequests,
        remaining: result.remaining,
        resetMs: config.windowMs,
    };
}
