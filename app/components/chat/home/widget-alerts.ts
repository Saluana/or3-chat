import type { WidgetSource } from '~~/shared/workspace-chat-home/source';

export function widgetStorage(user: string, workspace: string, id: string) {
    return 'or3:widget-source:' + JSON.stringify([user, workspace, id]);
}

export function selectedOption(key: string, source: WidgetSource) {
    if (!source.parameter) return 0;
    try {
        const index = Number(localStorage.getItem(key + ':option'));
        return Number.isInteger(index) && source.parameter.options[index] ? index : 0;
    } catch { return 0; }
}

export function alertsEnabled(key: string, source: WidgetSource, option: number) {
    try {
        return !!source.alert && localStorage.getItem(key + ':alerts') === JSON.stringify([source, option]);
    } catch { return false; }
}

// First valid sample establishes a baseline. Re-arm a threshold only after
// returning to the other side. Skip missing values and failed reads.
export function evaluateAlert(rule: NonNullable<WidgetSource['alert']>, value: unknown, previous: string | null) {
    if (value == null || typeof value === 'object') return;
    const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
    if (rule.when !== 'change' && !Number.isFinite(numeric)) return;
    const current = rule.when === 'change' ? value : rule.when === 'above' ? numeric > rule.value! : numeric < rule.value!;
    const sample = JSON.stringify(current);
    return { sample, notify: previous !== null && previous !== sample && (rule.when === 'change' || current === true) };
}
