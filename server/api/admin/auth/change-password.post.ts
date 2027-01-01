/**
 * @module server/api/admin/auth/change-password.post
 *
 * Purpose:
 * Rotates the Super Admin credentials.
 *
 * Responsibilities:
 * - Validates password strength policy
 * - Verifies current password before change
 * - Updates the local credentials file atomically
 */
import { defineEventHandler, createError, setResponseHeader } from 'h3';
import {
    readAdminCredentials,
    updateAdminCredentials,
} from '../../../admin/auth/credentials';
import {
    verifyPassword,
    hashPassword,
    validatePasswordStrength,
} from '../../../admin/auth/hash';
import { getAdminFromCookie, setAdminCookie } from '../../../admin/auth/jwt';
import {
    checkPasswordChangeRateLimit,
    clearPasswordChangeRateLimit,
} from '../../../admin/auth/rate-limit';
import { requireAdminMutation } from '../../../admin/guard';
import { requireAdminEnabled } from '../../../utils/admin/is-admin-enabled';

import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

interface ChangePasswordBody {
    currentPassword?: string;
    newPassword?: string;
}

/**
 * POST /api/admin/auth/change-password
 *
 * Purpose:
 * Update the stored password hash.
 *
 * Behavior:
 * 1. Requires a same-origin JSON request with the admin intent header.
 * 2. Authenticates current session via cookie.
 * 3. Re-verifies `currentPassword` (Sudo-mode check), at most five wrong
 *    guesses per account in 15 minutes.
 * 4. Checks `newPassword` complexity.
 * 5. Writes new hash to disk.
 *
 * Security:
 * - Requires active session + knowledge of old password (defense against session hijacking).
 * - The session cookie is also sent by sibling subdomains, hence the origin check.
 */
export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);
    requireAdminMutation(event, { requireJson: true });

    // Require valid admin session
    const adminClaims = await getAdminFromCookie(event);
    if (!adminClaims) {
        throw createError({
            statusCode: 401,
            statusMessage: 'Unauthorized',
        });
    }

    const body = await readLimitedJsonBody<ChangePasswordBody | null>(event);
    const { currentPassword, newPassword } = body ?? {};

    // Validate input
    if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string' || !newPassword) {
        throw createError({
            statusCode: 400,
            statusMessage: 'Current password and new password are required',
        });
    }

    // Read current credentials
    const credentials = await readAdminCredentials();
    if (!credentials) {
        throw createError({
            statusCode: 500,
            statusMessage: 'Admin credentials not found',
        });
    }

    // Reserve the attempt before the slow hash, so parallel guesses count too.
    const budget = checkPasswordChangeRateLimit(credentials.username);
    if (!budget.allowed) {
        setResponseHeader(event, 'Retry-After', Math.max(1, Math.ceil((budget.resetAt - Date.now()) / 1000)));
        throw createError({
            statusCode: 429,
            statusMessage: 'Too many password attempts. Please try again later.',
        });
    }

    // Verify current password
    const passwordValid = await verifyPassword(currentPassword, credentials.password_hash_bcrypt);
    if (!passwordValid) {
        throw createError({
            statusCode: 401,
            statusMessage: 'Current password is incorrect',
        });
    }
    clearPasswordChangeRateLimit(credentials.username);

    // Validate new password strength
    const strengthCheck = validatePasswordStrength(newPassword);
    if (!strengthCheck.valid) {
        throw createError({
            statusCode: 400,
            statusMessage: `Password does not meet requirements: ${strengthCheck.errors.join(', ')}`,
        });
    }

    // Hash and save new password
    const newHash = await hashPassword(newPassword);
    await updateAdminCredentials({
        password_hash_bcrypt: newHash,
    });

    await setAdminCookie(event, credentials.username, newHash);

    return {
        success: true,
    };
});
