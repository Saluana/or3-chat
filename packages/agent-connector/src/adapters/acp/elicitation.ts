/**
 * Turns an ACP `elicitation/create` form into question fields, and checks the answers.
 * Anything OR3 cannot show faithfully, and anything that asks for a secret, is declined.
 */

import vm from 'node:vm';

import {
    answerProblem,
    isAgentQuestionField,
    isIdentifier,
    readAnswers,
    type AgentAnswers,
    type AgentQuestionField,
} from '../../contracts/index.ts';
import { oneLine, visibleText } from './permissions.ts';
import type { createRedactor } from './redact.ts';

export interface QuestionForm {
    message: string;
    fields: AgentQuestionField[];
    /** The agent stops waiting after this long. */
    timeoutMs?: number;
    /** What the agent expects as the choice when the owner only wrote a note, by question. */
    others: Map<string, string>;
}

/** Codex's catch-all choice. The note field next to it already offers the same thing. */
const OTHER_CHOICE = 'None of the above';
const MAX_FIELDS = 20;
const MAX_OPTIONS = 100;
const MAX_MESSAGE = 4_000;

const SECRET = String.raw`(?:pass(?:word|phrase|code)|passwd|secret|(?:api|access|private|secret|recovery)[\s_-]?key|(?:access|refresh|auth|bearer|api)?[\s_-]?token|credentials?|cookie|pin|otp|one[\s-]?time code|verification code|seed phrase|card number|cvv|cvc)`;
const SECRET_ID = new RegExp(String.raw`(?:^|[^a-z])${SECRET}(?:$|[^a-z])`, 'i');
const SECRET_LABEL = new RegExp(String.raw`(?:^|[^a-z])${SECRET}\s*(?:\([^)]*\))?\s*[:?.]?\s*$`, 'i');
const ASKS_FOR_SECRET = new RegExp(
    String.raw`\b(?:enter|paste|provide|type|share|send|give|supply|input|what(?:'s|’s| is| are))\b[^.?!\n]{0,40}[^a-z]${SECRET}(?:$|[^a-z])`,
    'i',
);

const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
const codexMeta = (value: Record<string, unknown>) =>
    isObject(value._meta) && isObject(value._meta.codex) ? value._meta.codex : {};
/** The agent asked and carried on. It treats any reply, even a cancel, as something the owner said. */
export const isDetachedForm = (params: unknown) => isObject(params) && codexMeta(params).delivery === 'async';
const optionalNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** Undefined means OR3 cannot show this form. `secret` means it must not. */
export function describeForm(params: unknown, redact: ReturnType<typeof createRedactor>): QuestionForm | 'secret' | undefined {
    if (!isObject(params) || !isObject(params.requestedSchema)) return undefined;
    const { requestedSchema: schema } = params;
    if (!isObject(schema.properties) || (schema.type !== undefined && schema.type !== 'object')) return undefined;
    const properties = Object.entries(schema.properties);
    if (!properties.length || properties.length > MAX_FIELDS) return undefined;
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.some((name) => !properties.some(([id]) => id === name))) return undefined;

    const rawMessage = typeof params.message === 'string' ? params.message : '';
    const text = (value: unknown, max: number) => (typeof value === 'string' ? oneLine(redact(value), max) : '');
    const fields: AgentQuestionField[] = [];
    const notes = new Map<AgentQuestionField, string>();
    const others = new Map<string, string>();
    for (const [id, property] of properties) {
        if (!isIdentifier(id) || id === '__proto__' || !isObject(property)) return undefined;
        const field = describeField(id, property, required.includes(id), text, redact);
        if (!field) return undefined;
        const meta = codexMeta(property);
        const typed = field.type === 'text' || field.type === 'number' || field.type === 'integer';
        if (
            meta.isSecret === true ||
            property.format === 'password' ||
            property.writeOnly === true ||
            (typed &&
                (SECRET_ID.test(id.replace(/([a-z])([A-Z])/g, '$1_$2')) ||
                    // A note beside a question repeats nothing of it, and Codex marks secret ones itself.
                    [property.title, property.description, meta.role === 'user_note' ? undefined : rawMessage].some(
                        (value) => typeof value === 'string' && (SECRET_LABEL.test(value) || ASKS_FOR_SECRET.test(value)),
                    )))
        ) {
            return 'secret';
        }
        if (meta.role === 'user_note' && field.type === 'text' && typeof meta.questionId === 'string')
            notes.set(field, meta.questionId);
        fields.push(field);
    }

    // JSON object properties can arrive in either order.
    for (const [field, questionId] of notes) {
        const question = fields.find(other => !notes.has(other) && other.id === questionId);
        if (question) {
            field.noteFor = question.id;
            const last = question.options?.at(-1);
            if (question.options && question.options.length > 1 && last?.value === OTHER_CHOICE && /\bnote\b/i.test(last.description ?? '')) {
                question.options.pop();
                others.set(question.id, last.value);
            }
        }
    }

    const timeoutMs = optionalNumber(codexMeta(params).autoResolutionMs);
    const message = visibleText(redact(rawMessage)).trim();
    return {
        message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message || 'The agent has a question',
        fields,
        others,
        ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeoutMs } : {}),
    };
}

function describeField(
    id: string,
    property: Record<string, unknown>,
    required: boolean,
    text: (value: unknown, max: number) => string,
    redact: ReturnType<typeof createRedactor>,
): AgentQuestionField | undefined {
    const description = text(property.description, 1_000);
    const field: AgentQuestionField = {
        id,
        label: text(property.title, 500) || oneLine(redact(id)),
        ...(description ? { description } : {}),
        type: 'text',
        required,
    };
    const choices = (titled: unknown, plain: unknown) => {
        const items: unknown[] | undefined = Array.isArray(titled)
            ? titled
            : Array.isArray(plain)
              ? plain.map((value: unknown) => ({ const: value }))
              : undefined;
        if (!items?.length || items.length > MAX_OPTIONS) return undefined;
        const options: NonNullable<AgentQuestionField['options']> = [];
        for (const item of items) {
            // The exact value goes back to the agent, so one that would need redacting cannot be offered.
            if (!isObject(item) || typeof item.const !== 'string' || redact(item.const) !== item.const) return undefined;
            const detail = text(item.description, 500);
            const label = text(item.title, 200) || oneLine(item.const) || 'Empty';
            options.push({ value: item.const, label, ...(detail ? { description: detail } : {}) });
        }
        return new Set(options.map((option) => option.value)).size === options.length ? options : undefined;
    };
    const limits = (min: unknown, max: unknown) => {
        const [low, high] = [optionalNumber(min), optionalNumber(max)];
        if (low !== undefined) field.min = low;
        if (high !== undefined) field.max = high;
    };

    switch (property.type) {
        case 'string': {
            if (property.oneOf != null || property.enum != null) {
                field.type = 'select';
                field.options = choices(property.oneOf, property.enum);
                if (!field.options) return undefined;
                break;
            }
            limits(property.minLength, property.maxLength);
            const { format, pattern } = property;
            // An unknown format is a hint, not a rule the answer has to meet.
            if (format === 'email' || format === 'uri' || format === 'date' || format === 'date-time') field.format = format;
            if (typeof pattern === 'string') {
                if (pattern.length > 1_000 || matches(pattern, '') === undefined) return undefined;
                field.pattern = pattern;
            }
            break;
        }
        case 'number':
        case 'integer':
            field.type = property.type;
            limits(property.minimum, property.maximum);
            break;
        case 'boolean':
            field.type = 'boolean';
            break;
        case 'array': {
            if (!isObject(property.items)) return undefined;
            field.type = 'multiselect';
            field.options = choices(property.items.anyOf ?? property.items.oneOf, property.items.enum);
            if (!field.options) return undefined;
            limits(property.minItems, property.maxItems);
            break;
        }
        default:
            return undefined;
    }
    const value = property.default;
    if (value !== undefined && value !== null && !answerProblem(field, value)) {
        // The agent wrote it, so it is redacted like the rest of the card.
        if (typeof value !== 'string' || redact(value) === value) field.default = value as AgentQuestionField['default'];
    }
    return isAgentQuestionField(field) ? field : undefined;
}

/** Undefined when the pattern cannot be used. An agent's pattern may be slow on purpose, so time is limited. */
function matches(pattern: string, value: string): boolean | undefined {
    try {
        return vm.runInNewContext(
            'let r; try { r = new RegExp(pattern, "u") } catch { r = new RegExp(pattern) } r.test(value)',
            { pattern, value },
            { timeout: 100 },
        ) as boolean;
    } catch {
        return undefined;
    }
}

/** The answers to send, or undefined when any of them breaks the agent's rules. */
export function checkAnswers(form: AgentQuestionField[], input: unknown): AgentAnswers | undefined {
    const answers = readAnswers(form, input);
    if (!answers) return undefined;
    for (const { id, pattern } of form) {
        const value = answers[id];
        if (pattern && typeof value === 'string' && matches(pattern, value) !== true) return undefined;
    }
    return answers;
}

/** Answers the agent isn't waiting for, written as the message that brings them to it. */
export function answerMessage(form: AgentQuestionField[], answers: AgentAnswers): string {
    const said = (field: AgentQuestionField) => {
        const value = answers[field.id];
        const label = (item: string) => field.options?.find((option) => option.value === item)?.label ?? item;
        if (value === undefined) return '';
        if (typeof value === 'boolean') return value ? 'Yes' : 'No';
        return Array.isArray(value) ? value.map(label).join(', ') : label(String(value)).trim();
    };
    return form
        .filter((field) => !field.noteFor)
        .map((field) => {
            const parts = [field, ...form.filter((note) => note.noteFor === field.id)].map(said).filter(Boolean);
            return parts.length ? `> ${field.label}\n\n${parts.join('\n\n')}` : '';
        })
        .filter(Boolean)
        .join('\n\n');
}
