import { createRegistry } from '../_registry';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';

export interface HistoryActionRegistryItem<TDocument> {
    id: string;
    /** Owning plugin used for enabled-state and server access checks. */
    pluginId?: string;
    /** Optional per-contribution access requirements. */
    access?: PluginGatePolicy;
    icon: string;
    label: string;
    order?: number;
    handler: (ctx: { document: TDocument }) => void | Promise<void>;
}

/** @deprecated Use the document or thread history action API for access-aware registration. */
export function createHistoryActionRegistry<TDocument, TAction extends HistoryActionRegistryItem<TDocument>>(
    globalKey: string
) {
    const { register, unregister, useItems, listIds } = createRegistry<TAction>(globalKey);
    return { register, unregister, useItems, listIds };
}
