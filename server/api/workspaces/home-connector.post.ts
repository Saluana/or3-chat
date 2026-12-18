import { defineEventHandler, getHeader } from 'h3';
import { z } from 'zod';
import { cloudConnectorBindingSchema } from '../../../shared/chat/cloud-connectors';
import { widgetConnector } from '../../../shared/workspace-chat-home/connector';
import { connectorRequestAccess, denied } from '../../connectors/access';
import { useService } from '../../connectors/service';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { readWorkspaceHome } from '../../workspaces/chat-home';
import { requireWorkspaceSession } from './_helpers';

const request = z.strictObject({
    ...cloudConnectorBindingSchema.shape, toolName: z.string().max(64), blockId: z.uuid(), assetId: z.uuid(),
    preview: z.boolean(), connector: widgetConnector,
});

export default defineEventHandler(async event => {
    requireCloudMutation(event);
    const access = await connectorRequestAccess(event, true);
    if (getHeader(event, 'x-or3-connector-approval') !== 'widget') throw denied();
    const parsed = request.safeParse(await readLimitedJsonBody(event, 32768));
    if (!parsed.success) throw denied();
    const { connector, blockId, assetId, preview, toolName, grant, revision } = parsed.data;
    const session = await requireWorkspaceSession(event);
    if (session.user?.id !== access.userId || session.workspace?.id !== access.workspaceId) throw denied();
    const home = await readWorkspaceHome(event, session, access.workspaceId, { includeDesigns: false });
    const allowed = preview ? home.canEdit && home.canUploadArtwork : home.layout?.rows.some(row =>
        row.cells.some(cell => cell.blocks.some(block => block.kind === 'generated' && block.id === blockId &&
            block.assetId === assetId && JSON.stringify(block.connector) === JSON.stringify(connector))));
    if (!allowed) throw denied();
    const controller = new AbortController();
    const abort = () => controller.abort();
    event.node.res.once('close', abort);
    try {
        const result = await useService(event, access, connector.id, controller.signal,
            { threadId: '', grant, revision, toolName, args: connector.args }, connector);
        if (!result.result || ('catalogChanged' in result && result.catalogChanged)) throw denied();
        return { values: JSON.parse(result.result) as unknown };
    } finally {
        event.node.res.off('close', abort);
    }
});
