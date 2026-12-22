import { parseAdminInput } from '../../../admin/input';
import { createError, defineEventHandler } from 'h3';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';
import { z } from 'zod';
import {
    ADMIN_WEBHOOK_EVENT_TYPES,
} from '../../../../shared/webhooks/event-types';
import {
    normalizeCustomHookNames,
    refreshAdminWebhookListeners,
    requireAdminWebhook,
    requireAdminWebhookApiContext,
    requireWebhookId,
    serializeWebhook,
    validateWebhookTargetUrl,
} from './_helpers';

const BodySchema = z
    .object({
        url: z.string().min(1).optional(),
        label: z.string().trim().max(100).optional(),
        events: z.array(z.enum(ADMIN_WEBHOOK_EVENT_TYPES)).optional(),
        custom_hooks: z.array(z.string()).optional(),
        workspace_id: z.string().min(1).nullable().optional(),
    })
    .refine((value) => Object.keys(value).length > 0, {
        message: 'At least one field must be updated',
    });

export default defineEventHandler(async (event) => {
    const { store } = await requireAdminWebhookApiContext(event, {
        mutation: true,
    });
    const body = parseAdminInput(BodySchema, await readLimitedJsonBody(event));
    const webhookId = requireWebhookId(event);
    const existing = await requireAdminWebhook(store, webhookId);

    if (body.url && body.url !== existing.url) {
        await validateWebhookTargetUrl(body.url);
    }

    const nextCustomHooks =
        body.custom_hooks === undefined
            ? existing.custom_hooks
            : normalizeCustomHookNames(body.custom_hooks);
    const nextEvents = body.events ?? existing.events;

    if (nextEvents.length === 0 && nextCustomHooks.length === 0) {
        throw createError({
            statusCode: 400,
            statusMessage: 'At least one event or custom hook is required',
        });
    }

    const patch: Parameters<typeof store.updateWebhook>[1] = {};
    if (body.url !== undefined) {
        patch.url = body.url;
    }
    if (body.label !== undefined) {
        patch.label = body.label;
    }
    if (body.events !== undefined) {
        patch.events = body.events;
    }
    if (body.custom_hooks !== undefined) {
        patch.custom_hooks = nextCustomHooks;
    }
    if (body.workspace_id !== undefined) {
        patch.workspace_id = body.workspace_id;
    }

    const updated = await store.updateWebhook(webhookId, patch);

    await refreshAdminWebhookListeners();

    return {
        webhook: serializeWebhook(updated),
    };
});
