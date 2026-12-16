import { useToolRegistry } from '~/utils/chat/tools-public';
import { widgetToolPolicy } from '~~/shared/workspace-chat-home/tools';
import { validateToolDefinition } from '~~/shared/chat/tool-schema';
import { PORTABLE_FILE_COUNT, PORTABLE_FILE_GRANTS, PORTABLE_FILE_METHODS, portableFileOperation } from '@or3/plugin-sdk';
import { captureWorkspaceOperation, workspaceFilesAvailable, workspaceToolsAvailable } from '~/utils/chat/workspace-access';
import { readPortableFileExport, withPortableFileTransfer } from './portable-file-transfer';
import { getOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { importWorkspaceFile } from '~/db/workspace-files';
import { readPortableWorkspaceFiles, resolvePortableChatFileIds } from './portable-workspace-files';
import { bindPortableFileRequests, ensurePortableClientActivation, getPortableClientSource, invokePortableToolRequest } from './portable-client-runtime';
import { registerToolCardBinding } from '~/composables/chat/tool-cards';
import { portableResultCard, portableResultCardModule } from '~/utils/chat/portable-result-card';

/**
 * Host-defined tool discovery failure codes. Shareable reports (diagnostics,
 * degraded contributions) carry only these codes: raw exception text can
 * embed plugin-influenced content or credentials, so it never leaves the
 * console here.
 */
export const TOOL_DISCOVERY_CODES = [
    'discovery-failed',
    'invalid-tool-catalog',
    'tool-definition-too-large',
    'invalid-tool-definition',
    'tool-name-not-namespaced',
    'invalid-tool-name',
] as const;

export type ToolDiscoveryCode = (typeof TOOL_DISCOVERY_CODES)[number];

export class ToolDiscoveryError extends Error {
    readonly code: ToolDiscoveryCode;
    constructor(code: ToolDiscoveryCode, message: string) {
        super(message);
        this.name = 'ToolDiscoveryError';
        this.code = code;
    }
}

function discoveryError(code: ToolDiscoveryCode, message: string): ToolDiscoveryError {
    return new ToolDiscoveryError(code, message);
}

/** Map any discovery failure to an allowlisted code; unknown errors degrade to `discovery-failed`. */
export function toolDiscoveryCode(error: unknown): ToolDiscoveryCode {
    if (error instanceof ToolDiscoveryError) return error.code;
    return 'discovery-failed';
}

/** Discover bounded, namespaced tools only for an approved workspace source. */
export async function registerPortableTools(pluginId: string): Promise<() => void> {
    const source = getPortableClientSource(pluginId);
    if (!source?.descriptor.effectiveGrants.includes('tools.register.client')) return () => {};
    const result = await invokePortableToolRequest(pluginId, 'runtime.tools');
    if (!Array.isArray(result) || result.length > 32) {
        throw discoveryError('invalid-tool-catalog', 'Plugin returned an invalid tool catalog.');
    }
    const stillCurrent = () => {
        const next = getPortableClientSource(pluginId);
        return next?.workspaceId === source.workspaceId && next.descriptor.descriptorKey === source.descriptor.descriptorKey && next.descriptor.effectiveGrants.includes('tools.register.client');
    };
    const prefix = `${pluginId.replace(/[^a-z0-9]/g, '_')}_`;
    const definitions = result.map((raw: unknown) => {
        if (JSON.stringify(raw).length > 16384) {
            throw discoveryError('tool-definition-too-large', 'Plugin tool definition is too large.');
        }
        const checked = validateToolDefinition(raw);
        // The validator's detail can echo plugin content; the shareable code
        // stays allowlisted while the detail goes to the console only.
        if (!checked.valid) throw discoveryError('invalid-tool-definition', `Plugin tool is invalid: ${checked.error}`);
        if (!checked.value.function.name.startsWith(prefix)) {
            throw discoveryError('tool-name-not-namespaced', 'Plugin tool name must use its publisher namespace.');
        }
        if (!/^[a-zA-Z0-9_]{1,64}$/.test(checked.value.function.name)) {
            throw discoveryError('invalid-tool-name', 'Invalid tool name.');
        }
        const { fileOperation: advertised, resultCard: advertisedCard } = raw as { fileOperation?: unknown; resultCard?: unknown };
        const fileOperation = advertised === undefined ? null : portableFileOperation(advertised);
        const resultCard = portableResultCard(advertisedCard, fileOperation !== null);
        const { name, description, parameters } = checked.value.function;
        if (fileOperation && (!parameters.properties || parameters.properties.fileIds
            || ![PORTABLE_FILE_GRANTS.workspace, PORTABLE_FILE_GRANTS.save]
                .every(grant => source.descriptor.effectiveGrants.includes(grant)))) {
            throw discoveryError('invalid-tool-definition', 'File tools need workspace file access and a reserved fileIds argument.');
        }
        const definition = { type: 'function' as const, function: {
            name, description,
            parameters: fileOperation ? {
                ...parameters,
                properties: { ...parameters.properties, fileIds: {
                    type: 'array',
                    description: 'Files in processing order. Use attachment:1, attachment:2, etc. for attachments in the current user message, or a saved file ID explicitly provided in that message.',
                    minItems: 1, maxItems: fileOperation.multiple ? PORTABLE_FILE_COUNT : 1,
                    items: { type: 'string', minLength: 1, maxLength: 200 },
                } },
                required: [...(parameters.required ?? []), 'fileIds'],
            } : parameters,
        } };
        if (fileOperation && !validateToolDefinition(definition).valid) {
            throw discoveryError('invalid-tool-definition', 'The file tool parameters are invalid.');
        }
        const recordingMetadata = (raw as { recordingMetadata?: unknown }).recordingMetadata === true;
        const requiresChatOptIn = recordingMetadata || fileOperation !== null || (raw as { requiresChatOptIn?: unknown }).requiresChatOptIn === true;
        // Never bridge message attachments, recording access or chat grants into Home.
        const advertisedWidget = (raw as { widget?: unknown }).widget;
        const widget = requiresChatOptIn ? undefined : widgetToolPolicy.safeParse(advertisedWidget).data;
        // A portable publisher can't lower the confirmation level for a write.
        return { definition: { ...definition, widget: widget?.mode === 'interactive'
            ? { mode: 'confirm' as const } : widget }, fileOperation, recordingMetadata, requiresChatOptIn, resultCard };
    });
    if (!stillCurrent()) return () => {};
    const handles: { dispose(): unknown }[] = [];
    try {
        for (const { definition, fileOperation, recordingMetadata, requiresChatOptIn, resultCard } of definitions) {
            const canReadRecordings = () => stillCurrent() && getPortableClientSource(pluginId)?.descriptor.effectiveGrants.includes('recordings.metadata.read');
            if (recordingMetadata && !canReadRecordings()) continue;
            const name = definition.function.name;
            handles.push(useToolRegistry().registerTool(
                { ...definition, runtime: 'client', ui: {
                    label: name.slice(prefix.length).replaceAll('_', ' '),
                    category: source.descriptor.name,
                    defaultEnabled: false,
                } },
                async (args, context) => {
                    const assertCurrentSource = () => {
                        if (!stillCurrent()) throw new Error('The plugin workspace or version changed.');
                    };
                    const assertAuthorized = async () => {
                        assertCurrentSource();
                        if (context.workspaceId !== null && context.workspaceId !== source.workspaceId) throw new Error('This tool belongs to another workspace.');
                        await context.assertToolAuthorized?.();
                        assertCurrentSource();
                    };
                    await assertAuthorized();
                    if (recordingMetadata) {
                        if (!canReadRecordings()) throw new Error('Recording metadata access changed.');
                        const scope = captureWorkspaceOperation(context);
                        if (scope.workspaceId !== source.workspaceId) throw new Error('This tool belongs to another workspace.');
                        const id = args.id;
                        if (id !== undefined && (typeof id !== 'string' || !id || id.length > 150)) throw new Error('Invalid recording ID.');
                        const { listRecordings } = await import('./portable-recordings');
                        const recordings = await listRecordings(scope, id as string | undefined);
                        await assertAuthorized();
                        scope.assertCurrent();
                        if (!canReadRecordings()) throw new Error('Recording metadata access changed.');
                        const result = await invokePortableToolRequest(pluginId, 'runtime.tool', { name, args, recordings });
                        await assertAuthorized();
                        scope.assertCurrent();
                        if (!canReadRecordings()) throw new Error('Recording metadata access changed.');
                        return JSON.stringify(result);
                    }
                    if (!fileOperation) {
                        const result = await invokePortableToolRequest(pluginId, 'runtime.tool', { name, args });
                        await assertAuthorized();
                        return JSON.stringify(result);
                    }

                    const { fileIds, ...options } = args;
                    const scope = captureWorkspaceOperation(context);
                    scope.assertCurrent('write');
                    const refs = await resolvePortableChatFileIds(scope, context, fileIds);
                    const target = await ensurePortableClientActivation(pluginId);
                    if (target?.status !== 'active' || !stillCurrent() || target.workspaceId !== scope.workspaceId) {
                        throw new Error('The plugin session is unavailable.');
                    }
                    const { request, assertCurrent: assertActivation } = bindPortableFileRequests(pluginId, target, PORTABLE_FILE_GRANTS.workspace);
                    const output = bindPortableFileRequests(pluginId, target, PORTABLE_FILE_GRANTS.save);
                    const assertCurrent = () => { scope.assertCurrent('write'); assertActivation(); output.assertCurrent(); };
                    const files = await readPortableWorkspaceFiles(scope, refs, fileOperation);
                    await assertAuthorized();
                    if (JSON.stringify(await resolvePortableChatFileIds(scope, context, fileIds)) !== JSON.stringify(refs)) {
                        throw new Error('The user’s file references changed. Retry from the current turn.');
                    }
                    const result = await withPortableFileTransfer(request, 'chat', files, fileOperation, async id => {
                        await assertAuthorized();
                        assertCurrent();
                        return request('runtime.tool', { name, args: options, fileTransferId: id });
                    }, assertCurrent, id => request(PORTABLE_FILE_METHODS.discard, { id }));
                    assertCurrent();
                    const value = result as { id?: unknown; summary?: unknown } | null;
                    if (typeof value?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u.test(value.id)) {
                        throw new Error('The operation did not produce a downloadable file.');
                    }
                    const file = await readPortableFileExport(output.request, value.id, assertCurrent);
                    await assertAuthorized();
                    const saved = await importWorkspaceFile({ ...scope, assertCurrent }, file, file.name);
                    return JSON.stringify({
                        workspaceId: scope.workspaceId,
                        output: { kind: 'file', id: saved.post.id, title: saved.post.title, mimeType: file.type, size: file.size },
                        ...(typeof value.summary === 'string' ? { summary: value.summary.slice(0, 1000) } : {}),
                    });
                },
                {
                    runtime: 'client',
                    ownerPluginId: pluginId,
                    widgetRevision: source.descriptor.descriptorKey,
                    manualWidget: !!definition.widget,
                    requiresChatOptIn,
                    available: context => stillCurrent() && (!recordingMetadata || Boolean(canReadRecordings()) && workspaceToolsAvailable(context) && workspaceFilesAvailable()) && (!fileOperation
                        || (workspaceToolsAvailable(context) && !getOfflineWorkspace() && workspaceFilesAvailable())),
                }
            ));
            if (resultCard) {
                handles.push(registerToolCardBinding({
                    tool: name, ownerPluginId: pluginId, available: stillCurrent,
                    label: source.descriptor.name,
                    source: { kind: 'page', module: portableResultCardModule(resultCard), readSavedResult: true },
                }));
            }
        }
    } catch (error) {
        for (const handle of handles) handle.dispose();
        throw error;
    }
    return () => {
        for (const handle of handles) handle.dispose();
    };
}
