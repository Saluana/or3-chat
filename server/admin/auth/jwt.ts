/**
 * JWT utilities for admin authentication.
 * Server-side only.
 */
import type { H3Event } from 'h3';
import { getCookie, setCookie, deleteCookie, createError } from 'h3';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { normalizeHost } from '../../utils/normalize-host';
import { getProxyRequestHost, getProxyRequestProtocol, normalizeProxyTrustConfig } from '../../utils/net/request-identity';
import { readAdminCredentials } from './credentials';
import { useRuntimeConfig } from '#imports';
import {
    resolveAdminDataDir,
    resolveAdminJwtSecretPath,
} from './data-paths';

async function credentialVersion(verifiedPasswordHash?: string): Promise<string | null> {
    const credentials = await readAdminCredentials();
    if (!credentials) return null;
    if (verifiedPasswordHash !== undefined && credentials.password_hash_bcrypt !== verifiedPasswordHash) {
        throw createError({ statusCode: 401, statusMessage: 'Admin credentials changed; sign in again' });
    }
    return createHash('sha256')
        .update(JSON.stringify([credentials.username, credentials.password_hash_bcrypt]))
        .digest('hex');
}

const LOCAL_COOKIE_NAME = process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE
    ? `or3_admin_${process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE}`
    : 'or3_admin';
// Use a separate name for local HTTP development. Never fall back to
// reading an unprefixed cookie on a secure deployment.
function adminCookie(event: H3Event) {
    const { security } = useRuntimeConfig(event);
    const proxy = normalizeProxyTrustConfig(security.proxy);
    const local = normalizeHost(getProxyRequestHost(event, proxy) ?? '') === 'localhost';
    const secure = security.forceHttps || getProxyRequestProtocol(event, proxy) !== 'http' ||
        (process.env.NODE_ENV === 'production' && !local);
    return { name: secure ? '__Host-or3_admin' : LOCAL_COOKIE_NAME, secure };
}

function clearLocalCookie(event: H3Event) {
    for (const path of ['/', '/admin']) deleteCookie(event, LOCAL_COOKIE_NAME, { path });
}

/**
 * Parse JWT expiry string to seconds.
 * Supports: s (seconds), m (minutes), h (hours), d (days)
 * Defaults to 24 hours if parsing fails.
 */
function parseExpiryToSeconds(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) {
        return 24 * 60 * 60; // Default: 24 hours
    }
    
    const value = parseInt(match[1]!, 10);
    const unit = match[2]!;
    
    switch (unit) {
        case 's': return value;
        case 'm': return value * 60;
        case 'h': return value * 60 * 60;
        case 'd': return value * 24 * 60 * 60;
        default: return 24 * 60 * 60;
    }
}

export type AdminJwtClaims = {
    kind: 'super_admin';
    username: string;
    credentialVersion: string;
    iat: number;
    exp: number;
};

/**
 * Get the JWT secret from runtime config or generate one.
 * The secret is persisted under OR3_ADMIN_DATA_DIR (default: .data) if
 * auto-generated.
 */
async function getJwtSecret(event: H3Event): Promise<string> {
    const config = useRuntimeConfig(event);
    const configuredSecret = config.admin.auth.jwtSecret;

    if (configuredSecret) {
        return configuredSecret;
    }

    // Require explicit configuration in production
    if (process.env.NODE_ENV === 'production') {
        throw new Error(
            'OR3_ADMIN_JWT_SECRET is required in production. ' +
            'Generate a secret with: openssl rand -hex 32'
        );
    }

    // Development-only: auto-generate and persist a secret
    const { readFile, writeFile, mkdir } = await import('fs/promises');
    const { randomBytes } = await import('crypto');

    const secretFile = resolveAdminJwtSecretPath();

    try {
        const secret = await readFile(secretFile, 'utf-8');
        return secret.trim();
    } catch (error: unknown) {
        if (
            !error
            || typeof error !== 'object'
            || !('code' in error)
            || error.code !== 'ENOENT'
        ) {
            throw error;
        }

        // Generate new secret - ensure the configured data directory exists
        await mkdir(resolveAdminDataDir(), { mode: 0o700, recursive: true });
        const secret = randomBytes(32).toString('hex');
        await writeFile(secretFile, secret, { mode: 0o600 });
        return secret;
    }
}

/**
 * Sign a JWT for super admin authentication.
 */
export async function signAdminJwt(
    event: H3Event,
    username: string,
    verifiedPasswordHash?: string
): Promise<string> {
    const config = useRuntimeConfig(event);
    const secret = await getJwtSecret(event);
    const expiry = config.admin.auth.jwtExpiry || '24h';

    const version = await credentialVersion(verifiedPasswordHash);
    if (!version) throw new Error('Admin credentials not initialized');
    const claims: Omit<AdminJwtClaims, 'iat' | 'exp'> = {
        kind: 'super_admin',
        username,
        credentialVersion: version,
    };

    return jwt.sign(claims, secret, {
        expiresIn: expiry as jwt.SignOptions['expiresIn'],
    });
}

/**
 * Verify a JWT and return the claims.
 * Returns null if invalid or expired.
 */
export async function verifyAdminJwt(
    event: H3Event,
    token: string
): Promise<AdminJwtClaims | null> {
    const secret = await getJwtSecret(event);

    try {
        const decoded = jwt.verify(token, secret, {
            algorithms: ['HS256'],
        }) as unknown;

        // Validate the claims structure at runtime
        if (
            typeof decoded !== 'object' ||
            decoded === null ||
            !('kind' in decoded) ||
            decoded.kind !== 'super_admin' ||
            !('username' in decoded) ||
            typeof decoded.username !== 'string' ||
            !decoded.username ||
            !('credentialVersion' in decoded) ||
            typeof decoded.credentialVersion !== 'string' ||
            decoded.credentialVersion !== await credentialVersion()
        ) {
            return null;
        }

        return decoded as AdminJwtClaims;
    } catch {
        return null;
    }
}

/**
 * Set the admin JWT cookie.
 */
export async function setAdminCookie(
    event: H3Event,
    username: string,
    verifiedPasswordHash?: string
): Promise<void> {
    const token = await signAdminJwt(event, username, verifiedPasswordHash);
    const config = useRuntimeConfig(event);
    const expiry = config.admin.auth.jwtExpiry || '24h';
    const maxAgeSeconds = parseExpiryToSeconds(expiry);

    const { name, secure } = adminCookie(event);
    setCookie(event, name, token, {
        httpOnly: true,
        secure,
        sameSite: 'strict',
        path: '/',
        maxAge: maxAgeSeconds,
    });
    if (secure && getCookie(event, LOCAL_COOKIE_NAME)) clearLocalCookie(event);
}

/**
 * Get admin JWT claims from the cookie.
 * Returns null if no cookie or invalid token.
 */
export async function getAdminFromCookie(
    event: H3Event
): Promise<AdminJwtClaims | null> {
    const token = getCookie(event, adminCookie(event).name);

    if (!token) {
        return null;
    }

    return await verifyAdminJwt(event, token);
}

/**
 * Clear the admin JWT cookie (logout).
 */
export function clearAdminCookie(event: H3Event): void {
    const { name, secure } = adminCookie(event);
    if (secure) deleteCookie(event, name, { path: '/', secure, httpOnly: true, sameSite: 'strict' });
    if (!secure || getCookie(event, LOCAL_COOKIE_NAME)) clearLocalCookie(event);
}
