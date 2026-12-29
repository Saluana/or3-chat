import type { PaletteAction, PaletteActionTarget, PaletteLoadContext } from '../types';

type ActivePaneTarget = Extract<PaletteActionTarget, { destination: string }> & {
    destination: 'active';
};

function paneActions(
    target: ActivePaneTarget,
    context: PaletteLoadContext
): { primary: PaletteAction; secondary: PaletteAction[] } {
    const canNew = context.canOpenNewPane();
    const key = target.kind === 'chat' ? target.threadId
        : target.kind === 'document' ? target.documentId
        : `${target.appId}:${target.recordId}`;
    return {
        primary: {
            id: `${target.kind}:open:${key}`,
            label: 'Open',
            target,
        },
        secondary: [
            {
                id: `${target.kind}:new-pane:${key}`,
                label: canNew ? 'Open in New Pane' : 'New pane unavailable',
                disabled: !canNew,
                disabledReason: canNew ? undefined : 'Pane capacity reached',
                target: { ...target, destination: 'new-pane' },
            },
        ],
    };
}

export function chatActions(threadId: string, context: PaletteLoadContext) {
    return paneActions({ kind: 'chat', threadId, destination: 'active' }, context);
}

export function documentActions(documentId: string, context: PaletteLoadContext) {
    return paneActions({ kind: 'document', documentId, destination: 'active' }, context);
}

export function paneAppActions(
    appId: string,
    recordId: string,
    context: PaletteLoadContext
) {
    return paneActions({ kind: 'pane-app', appId, recordId, destination: 'active' }, context);
}
