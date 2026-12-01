import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { z } from 'zod';
import { MAX_CLOUD_CONNECTOR_ACTIONS, MAX_CONNECTOR_UPLOAD_BYTES, cloudConnectorBindingSchema, cloudReadBindingSchema, connectorDeclinedResult, connectorApprovalSchema, connectorPermissionSchema, connectorRequestCardSchema, connectorJobTargetSchema } from '~~/shared/chat/cloud-connectors';
import { invitationSchema } from '~/utils/connectors/calendar-actions';
import { connectorRequestAccess, denied } from '../../connectors/access';
import { actionApprovalReceipt } from '../../connectors/action-approval';
import { openSettings } from '../../connectors/store';
import { authorizeCalendarCard } from '../../connectors/calendar';
import { readCalendarReceipt } from '../../connectors/calendar-receipt';
import { approveActions, checkConnectorJob, createService, disconnectMember, getConnector, listConnectors, readCloudChatGrants, readCloudConnectorOffers, removeService, renameService, savePastedKey, setActionPermission, setChatGrants, undoAutomaticApproval, useService } from '../../connectors/service';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';

const id = z.string().uuid();
const threadId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cardId = z.object({ messageId: z.string().min(1).max(128), callId: z.string().min(1).max(128) });
// A chat file sent by the connector upload action travels as base64 in its own, larger request.
const file = z.object({ data: z.string().max(4 * Math.ceil(MAX_CONNECTOR_UPLOAD_BYTES / 3)).regex(/^[A-Za-z0-9+/]*={0,2}$/) });
const fileHash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const body = z.discriminatedUnion('operation', [
    z.object({ operation: z.literal('list') }),
    z.object({ operation: z.literal('verify-offers'), threadId }),
    z.object({ operation: z.literal('read-grants'), threadId }),
    z.object({ operation: z.literal('add'), name: z.string().trim().min(1).max(120), url: z.string().max(2048),
        clientId: z.string().trim().min(1).max(512).optional(), issuer: z.string().trim().min(1).max(2048).optional(),
        signIn: z.enum(['none', 'members']).optional(),
        requestId: id.optional(), replaces: z.object({ id, revision: id }).optional() }),
    z.object({ operation: z.literal('test'), id }),
    z.object({ operation: z.literal('key'), id, key: z.string().trim().min(1).max(4096),
        replacement: cloudConnectorBindingSchema.optional() }),
    z.object({ operation: z.literal('approve'), id, revision: id, names: z.array(z.string().max(128)).max(MAX_CLOUD_CONNECTOR_ACTIONS) }),
    z.object({ operation: z.literal('permission'), id, revision: id, name: z.string().max(128), mode: connectorPermissionSchema }),
    z.object({ operation: z.literal('undo-automatic-approval'), id, revision: id, name: z.string().max(128) }),
    z.object({ operation: z.literal('disconnect'), id }),
    z.object({ operation: z.literal('remove'), id, revision: id }),
    z.object({ operation: z.literal('rename'), id, revision: id, name: z.string().trim().min(1).max(120) }),
    z.object({ operation: z.literal('grant'), threadId, initial: z.literal(true).optional(), entries: z.array(z.object({ id, grant: id, enabled: z.boolean() })).min(1).max(24) }),
    z.object({ operation: z.literal('call'), id, ...cloudConnectorBindingSchema.shape, threadId, toolName: z.string().max(64), args: z.record(z.string(), z.unknown()),
        resumeRead: cloudReadBindingSchema.optional(), file: file.optional() }),
    z.object({ operation: z.literal('prepare-action'), id, ...cloudConnectorBindingSchema.shape, threadId, toolName: z.string().max(64),
        args: z.record(z.string(), z.unknown()), card: connectorRequestCardSchema, fileHash: fileHash.optional() }),
    z.object({ operation: z.literal('review-action'), target: connectorApprovalSchema, card: connectorRequestCardSchema,
        args: z.record(z.string(), z.unknown()), decision: z.enum(['once', 'always', 'decline']), file: file.optional() }),
    z.object({ operation: z.literal('job-status'), target: connectorJobTargetSchema, card: connectorRequestCardSchema }),
    z.object({ operation: z.literal('calendar'), mode: z.enum(['book', 'find', 'validate']), invitation: invitationSchema,
        preview: z.string().max(16_384).optional(),
        card: cardId, requestId: id }),
    z.object({ operation: z.literal('calendar-receipt'), target: invitationSchema.shape.target, card: cardId }),
]);

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireCloudMutation(event);
    const access = await connectorRequestAccess(event, true);
    const uploading = getHeader(event, 'x-or3-connector-upload') === 'file';
    const parsed = body.safeParse(await readLimitedJsonBody(event, uploading ? 4 * Math.ceil(MAX_CONNECTOR_UPLOAD_BYTES / 3) + 32_768 : 32_768));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'This connector request could not be read.' });
    const input = parsed.data;
    const upload = 'file' in input && input.file ? new Uint8Array(Buffer.from(input.file.data, 'base64')) : undefined;
    if (upload && !uploading) throw createError({ statusCode: 400, statusMessage: 'This connector request could not be read.' });
    const controller = new AbortController();
    const abort = () => controller.abort();
    event.node.res.once('close', abort);
    try {
        switch (input.operation) {
            case 'list': return await listConnectors(event, access);
            case 'read-grants': return { grants: await readCloudChatGrants(event, access, input.threadId, controller.signal) };
            case 'verify-offers': {
                const offers = await readCloudConnectorOffers(event, access, input.threadId,
                    AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
                return { offers: Object.fromEntries([...offers].map(([name, { grant, revision }]) => [name, { grant, revision }])) };
            }
            case 'add': return await createService(event, access, input);
            case 'test': await useService(event, access, input.id, controller.signal); break;
            case 'key': await savePastedKey(event, access, input.id, input.key, controller.signal, input.replacement); break;
            case 'approve': await approveActions(event, access, input.id, input.revision, input.names); break;
            case 'permission': await setActionPermission(event, access, input.id, input.revision, input.name, input.mode); break;
            case 'remove': await removeService(event, access, input.id, input.revision); break;
            case 'rename': await renameService(event, access, input.id, input.revision, input.name); break;
            case 'undo-automatic-approval': await undoAutomaticApproval(event, access, input.id, input.revision, input.name); break;
            case 'disconnect': await disconnectMember(event, access, input.id); break;
            case 'grant': await setChatGrants(event, access, input.threadId, input.entries, controller.signal, input.initial); break;
            case 'call': return await useService(event, access, input.id, controller.signal, { ...input, upload });
            case 'prepare-action': return await useService(event, access, input.id, controller.signal, { ...input, prepare: input.card });
            case 'review-action': {
                if (getHeader(event, 'x-or3-connector-approval') !== 'action') throw denied();
                if (input.decision === 'decline') {
                    // Cancellation must race the claim itself, independently of the connection lease.
                    const receipt = await actionApprovalReceipt(openSettings(event, access), access, input);
                    await receipt.cancel();
                    return { result: connectorDeclinedResult() };
                }
                const { connectorId, threadId, toolName, revision, grant } = input.target;
                return await useService(event, access, connectorId, controller.signal, {
                    threadId, toolName, revision, grant, review: { ...input, decision: input.decision }, upload,
                });
            }
            case 'job-status': return await checkConnectorJob(event, access, input.target, input.card, controller.signal);
            case 'calendar-receipt': {
                const { target, card } = input;
                const { service, settings } = await getConnector(event, access, target.id, true);
                if (!service.actions.some(action => action.toolName === target.tool &&
                    action.calendar === 'calendar-invitation')) throw denied();
                await authorizeCalendarCard(access, { invitation: { target }, card }, service, controller.signal);
                const receipt = await readCalendarReceipt(settings, access.userId, target, JSON.stringify([card.messageId, card.callId]));
                await access.authorize();
                controller.signal.throwIfAborted();
                return { receipt };
            }
            case 'calendar': {
                const { invitation, requestId, card, mode, preview } = input;
                if (getHeader(event, 'x-or3-connector-approval') !== 'calendar') throw createError({ statusCode: 403 });
                const { id, threadId, tool, revision, grant } = invitation.target;
                return await useService(event, access, id, controller.signal, { threadId, toolName: tool, revision, grant,
                    approval: { invitation, requestId, card, preview, operation: mode } });
            }
        }
        return { ok: true };
    } finally { event.node.res.off('close', abort); }
});
