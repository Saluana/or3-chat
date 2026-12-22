/**
 * @module server/api/admin/extensions/uninstall.post
 *
 * Purpose:
 * Removes an installed extension from the file system.
 */
import { parseAdminInput } from '../../../admin/input';
import { defineEventHandler, readBody, createError } from 'h3';
import { useRuntimeConfig } from '#imports';
import { z } from 'zod';
import { requireAdminApi } from '../../../admin/api';
import {
    uninstallExtension,
    invalidateExtensionsCache,
} from '../../../admin/extensions/extension-manager';
import { ExtensionIdSchema } from '../../../admin/extensions/types';

const BodySchema = z.object({
    id: ExtensionIdSchema,
    kind: z.enum(['plugin', 'theme', 'admin_plugin']),
});

/**
 * POST /api/admin/extensions/uninstall
 *
 * Purpose:
 * Delete an extension by ID.
 *
 * Behavior:
 * - Validates kind/id.
 * - Removes directory physically.
 * - Invalidates cache.
 *
 * Security:
 * - Admin-only (Owner-only mutation).
 * - Directory traversal prevented by ID sanitization in manager.
 */
export default defineEventHandler(async (event) => {
    await requireAdminApi(event, { ownerOnly: true, mutation: true });

    const body = parseAdminInput(BodySchema, await readBody(event));

    try {
        await uninstallExtension(body.kind, body.id, {
            protectedThemeId: body.kind === 'theme'
                ? useRuntimeConfig(event).public.or3.site.defaultTheme
                : undefined,
        });
        invalidateExtensionsCache();
    } catch (error) {
        throw createError({
            statusCode: 400,
            statusMessage: error instanceof Error ? error.message : 'Uninstall failed',
        });
    }

    return {
        ok: true,
        restartRequired: body.kind === 'theme' || body.kind === 'admin_plugin',
    };
});
