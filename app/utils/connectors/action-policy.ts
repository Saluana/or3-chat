import { asConnectorRecord } from './mcp-client';
import { calendarOperation, isHighImpactConnectorDefinition } from './calendar-actions';

export function classifyConnectorAction(value: Record<string, unknown>) {
    const operation = calendarOperation(value);
    if (asConnectorRecord(value.execution)?.taskSupport === 'required') return;
    // Keep the specialized calendar's internal calls out of generic dispatch.
    if (asConnectorRecord(value._meta)?.['or3.chat/calendar'] === 1 &&
        (value.name === 'check_time' || value.name === 'find_invitation' ||
            (value.name === 'send_invitation' && operation !== 'calendar-invitation'))) return;
    const calendar = operation === 'calendar-times' || operation === 'calendar-invitation' ? operation : undefined;
    const readOnly = asConnectorRecord(value.annotations)?.readOnlyHint === true;
    const alwaysAsk = calendar === 'calendar-invitation' || isHighImpactConnectorDefinition(value);
    return { calendar, readOnly: readOnly && !alwaysAsk, alwaysAsk } as const;
}
