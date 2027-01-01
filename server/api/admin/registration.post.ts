import { readRemotePluginPolicy } from '../../admin/remote-plugins';
import { remoteAdmin, saveRemoteMode } from '../../admin/remote-registration';
import { parseAdminInput } from '../../admin/input';
import { createError, defineEventHandler, readBody, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { z } from 'zod';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { hasRestartController, saveRestartConfiguration, restartControlError } from '../../admin/system/server-control';
import { resolveRegistrationMode } from '../../auth/registration';

const Body = z.object({ mode: z.enum(['open', 'invite_only', 'disabled']), confirmOpen: z.boolean().optional(), expectedRevision: z.string().min(1).max(128) }).strict();

export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    enforceGenericAdminRateLimit(event, 'registration-write');
    const parsed = parseAdminInput(Body, await readBody(event), 'Choose a valid registration mode.');
    const config = useRuntimeConfig(event);
    const currentMode = resolveRegistrationMode(config);
    const inviteSigningConfigured = Boolean(config.auth.invite.tokenSecret.trim());
    if (parsed.mode === 'invite_only' && !inviteSigningConfigured) {
        throw createError({ statusCode: 400, statusMessage: 'Set up invitations before choosing Invite only.' });
    }
    if (remoteAdmin()?.saveMode) {
        if (parsed.mode === 'open' && currentMode !== 'open' && !parsed.confirmOpen) {
            throw createError({ statusCode: 400, statusMessage: 'Confirm open registration first.' });
        }
        if (parsed.mode === 'open' && readRemotePluginPolicy().mode === 'everyone') {
            throw createError({ statusCode: 409, statusMessage: 'Limit remote trusted plugins before opening registration.' });
        }
        const savedRevision = await saveRemoteMode(parsed.mode, parsed.expectedRevision);
        return { currentMode: parsed.mode, savedMode: parsed.mode, restartRequired: false,
            inviteSigningConfigured, savedRevision, application: 'live' };
    }
    if (!hasRestartController()) return restartControlError('configuration_unsupported', 501);
    const lifecycle = await saveRestartConfiguration({ OR3_AUTH_REGISTRATION_MODE: parsed.mode }, parsed.expectedRevision);
    const savedMode = lifecycle.savedSettings?.registrationMode ?? parsed.mode;
    return { currentMode, savedMode, restartRequired: savedMode !== currentMode, inviteSigningConfigured,
        savedRevision: lifecycle.savedRevision, application: lifecycle.capability.applySaved ? 'restart' : 'unsupported' };
});
