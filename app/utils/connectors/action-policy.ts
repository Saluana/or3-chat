import { asConnectorRecord } from './mcp-client';
import { calendarOperation } from './calendar-actions';

/** Trusted read hints and the reserved calendar write contract, shared by both transports. */
export function classifyConnectorAction(value: Record<string, unknown>) {
    const calendar = calendarOperation(value);
    if (calendar === 'check_time' || calendar === 'find_invitation' ||
        asConnectorRecord(value.execution)?.taskSupport === 'required') return;
    if (value.name === 'send_invitation') return calendar === 'calendar-invitation' ? calendar : undefined;
    if (asConnectorRecord(value.annotations)?.readOnlyHint !== true) return;
    return calendar === 'calendar-times' ? calendar : 'read';
}
