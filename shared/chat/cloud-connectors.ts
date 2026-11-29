import { z } from 'zod';
import type { JsonSchemaObject } from './tool-schema';

/** Live member and catalog identity that a resumed read must still use. */
export const cloudReadBindingSchema = z.object({
    grant: z.string().uuid(),
    revision: z.string().uuid(),
    accountId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type CloudReadBinding = z.infer<typeof cloudReadBindingSchema>;

export type CloudConnectorFailure = 'sign-in-expired' | 'vault-unavailable' | 'temporary-failure' | 'incompatible';
export type CloudConnectorStatus = 'ready' | 'disconnected' | 'needs-key' | CloudConnectorFailure;

export interface CloudConnectorAction {
    name: string;
    label: string;
    toolName: string;
    description: string;
    parameters: JsonSchemaObject;
    calendar?: 'calendar-invitation' | 'calendar-times';
}

export interface CloudConnectorRow {
    id: string;
    revision: string;
    name: string;
    url: string;
    signIn: boolean;
    disconnectPending: boolean;
    retired: boolean;
    grant: string | null;
    account: string | null;
    accountId: string | null;
    status: CloudConnectorStatus;
    actions: CloudConnectorAction[];
    selectedActions: string[];
    lastTestedAt: number | null;
    lastUsedAt: number | null;
}

export const cloudConnectorRemoteDefinition = (action: CloudConnectorAction) => ({
    type: 'function' as const,
    function: { name: action.toolName, description: action.description, parameters: action.parameters },
    ui: { label: action.label },
});

export const cloudConnectorMessages: Record<CloudConnectorFailure, string> = {
    'sign-in-expired': 'Your sign-in expired. Sign in again to continue.',
    'vault-unavailable': 'Saved sign-ins are temporarily unavailable. Try again.',
    'temporary-failure': 'This connector is temporarily unavailable. Try again.',
    incompatible: 'This connector has no compatible actions.',
};

const modelPerson = { type: 'string' as const, maxLength: 160 };
export const calendarProposalParameters: JsonSchemaObject = {
    type: 'object',
    properties: { organizer: modelPerson, guest: modelPerson, slotId: { type: 'string', maxLength: 128 } },
    required: ['organizer', 'guest', 'slotId'],
    additionalProperties: false,
};

export function cloudConnectorDefinition(action: CloudConnectorAction) {
    const definition = cloudConnectorRemoteDefinition(action);
    if (action.calendar === 'calendar-times') definition.function.description =
        'Find times for an organizer and guest. Available times appear in an interactive card.';
    if (action.calendar === 'calendar-invitation') {
        definition.function.description = 'Propose an invitation for review using a slot ID returned by Find times. This does not send the invitation.';
        definition.function.parameters = calendarProposalParameters;
    }
    return definition;
}
