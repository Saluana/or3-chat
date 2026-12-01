import { createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../api';
import { rolloutCandidateFor, rolloutCoordinatorFor } from './rollout-route-support';
import { expectedRolloutRevision, respondToRolloutMutation, rolloutHttpError } from './rollout-route-error';

export function defineRolloutMutation(action: 'start' | 'continue' | 'retry' | 'cancel') {
    return defineEventHandler(async (event) => {
        await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
        setResponseHeader(event, 'Cache-Control', 'no-store');
        const coordinator = rolloutCoordinatorFor(event);
        const id = getRouterParam(event, 'operationId') ?? '';
        const record = await coordinator.deps.records.read(id);
        if (!record) throw createError({ statusCode: 404, statusMessage: 'Rollout not found' });

        const revision = await expectedRolloutRevision(event);
        try {
            const operation = action === 'cancel'
                ? coordinator.cancel(id, revision)
                : coordinator[action](id, (await rolloutCandidateFor(record.pluginId, !record.enabled)).candidate, revision);
            return await respondToRolloutMutation(event, coordinator, id, operation);
        } catch (error) {
            throw rolloutHttpError(error);
        }
    });
}
