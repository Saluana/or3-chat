/**
 * @module server/api/admin/auth/logout.post
 *
 * Purpose:
 * Terminates the admin session.
 */
import { defineEventHandler, createError } from 'h3';
import { clearAdminCookie } from '../../../admin/auth/jwt';
import { requireAdminMutation } from '../../../admin/guard';
import { requireAdminEnabled } from '../../../utils/admin/is-admin-enabled';

/**
 * POST /api/admin/auth/logout
 *
 * Purpose:
 * Clears the deployment admin session cookie.
 *
 * Behavior:
 * - Requires same-origin admin mutation intent.
 * - Sets the cookie to expire immediately.
 * - Requires POST method.
 */
export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);

    // Only POST allowed
    if (event.method !== 'POST') {
        throw createError({
            statusCode: 405,
            statusMessage: 'Method Not Allowed',
        });
    }

    requireAdminMutation(event);

    // Clear the cookie
    clearAdminCookie(event);

    return {
        success: true,
    };
});
