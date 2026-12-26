import type { WidgetSource } from '~~/shared/workspace-chat-home/source';

export function widgetStorage(user: string, workspace: string, id: string) {
    return 'or3:widget-source:' + JSON.stringify([user, workspace, id]);
}

export function selectedOption(key: string, source: WidgetSource) {
    if (!source.parameter) return 0;
    try {
        const raw = localStorage.getItem(key + ':option');
        if (!raw) return 0;
        const value: unknown = JSON.parse(raw);
        // Earlier versions stored an index. New choices include quotes, even
        // for numeric strings like "25", and survive option reordering.
        if (typeof value === 'string') return Math.max(0, source.parameter.options.indexOf(value));
        return typeof value === 'number' && Number.isInteger(value) && source.parameter.options[value] ? value : 0;
    } catch { return 0; }
}

export function alertSignature(source: WidgetSource, option: number) {
    const p = source.parameter;
    if (!p) return JSON.stringify([source, option]);
    return JSON.stringify([{ ...source, parameter: { ...p, options: [...p.options].sort() } }, p.options[option]]);
}

export function hasPreference(key: string, source: WidgetSource, option: number) {
    const saved = localStorage.getItem(key);
    return saved === alertSignature(source, option) || saved === JSON.stringify([source, option]);
}

export function alertsEnabled(key: string, source: WidgetSource, option: number) {
    try {
        return !!source.alert && hasPreference(key + ':alerts', source, option);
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
