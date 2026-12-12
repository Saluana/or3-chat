import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';
import { getPluginGateDecision } from './access-gate';

export type ChromeActionColor =
    | 'neutral'
    | 'primary'
    | 'secondary'
    | 'success'
    | 'warning'
    | 'error'
    | 'info'
    | 'inverse-primary';

export interface ChromeAction<Context> {
    id: string;
    icon: string;
    label?: string;
    tooltip?: string;
    color?: ChromeActionColor;
    handler: (context: Context) => void | Promise<void>;
    pluginId?: string;
    access?: PluginGatePolicy;
    /** Lower values appear first. The default order is 200. */
    order?: number;
    visible?: (context: Context) => boolean;
    disabled?: (context: Context) => boolean;
}

/** Header, composer and footer actions share this projection. Equal orders stay stable. */
export function resolveChromeActions<Context, Action extends ChromeAction<Context>>(
    items: readonly Action[],
    context: Context,
) {
    return items
        .filter(action => getPluginGateDecision(action.pluginId, action.access).allowed)
        .filter(action => action.visible ? action.visible(context) : true)
        .sort((a, b) => (a.order ?? 200) - (b.order ?? 200))
        .map(action => ({ action, disabled: action.disabled ? action.disabled(context) : false }));
}
