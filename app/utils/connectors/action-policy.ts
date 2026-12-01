import { asConnectorRecord } from './mcp-client';
import { calendarOperation, isHighImpactConnectorDefinition } from './calendar-actions';
import { looksHighImpact } from '~~/shared/chat/cloud-connectors';

export function classifyConnectorAction(value: Record<string, unknown>) {
    const operation = calendarOperation(value);
    if (asConnectorRecord(value.execution)?.taskSupport === 'required') return;
    // Keep the specialized calendar's internal calls out of generic dispatch.
    if (asConnectorRecord(value._meta)?.['or3.chat/calendar'] === 1 &&
        (value.name === 'check_time' || value.name === 'find_invitation' ||
            (value.name === 'send_invitation' && operation !== 'calendar-invitation'))) return;
    const calendar = operation === 'calendar-times' || operation === 'calendar-invitation' ? operation : undefined;
    const hints = asConnectorRecord(value.annotations);
    const readOnly = hints?.readOnlyHint === true;
    // `alwaysAsk` means the tool asks first until someone allows it. Descriptions are long instructions that
    // often mention other tools' effects, so a tool marked read-only is judged by its name and title only.
    // The calendar's own tools are always fully checked.
    const trusted = readOnly && hints.destructiveHint !== true && asConnectorRecord(value._meta)?.['or3.chat/calendar'] !== 1;
    const title = typeof value.title === 'string' ? value.title : typeof hints?.title === 'string' ? hints.title : '';
    const alwaysAsk = calendar === 'calendar-invitation' ||
        (trusted ? looksHighImpact(String(value.name), '', title) : isHighImpactConnectorDefinition(value));
    return { calendar, readOnly: readOnly && !alwaysAsk, alwaysAsk } as const;
}
