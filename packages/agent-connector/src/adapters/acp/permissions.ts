/**
 * Turns an ACP `session/request_permission` into either an enforceable approval
 * or an ordinary question, and maps the user's decision back.
 *
 * Every request that carries anything actionable is an approval. An approval can
 * only be allowed when what it would do is shown in full.
 */

import type { ApprovalDecision, PermissionChoice } from '../types.ts';
import { createRedactor } from './redact.ts';

export interface AcpToolCall {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    // Agent-supplied, so entries may be null.
    locations?: Array<{ path?: string } | null>;
    content?: Array<{
        type?: string;
        path?: string;
        oldText?: string | null;
        newText?: string;
        content?: { type?: string; text?: string; uri?: string; resource?: { uri?: string; text?: string } };
    } | null>;
}

export interface PermissionDescription {
    kind: 'approval' | 'question';
    action: string;
    target: string;
    options: PermissionChoice[];
    canAllowOnce: boolean;
    canDeny: boolean;
}

export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

/** Deny offered when the agent has no reject option of its own. */
export const SYNTHETIC_DENY_ID = 'or3-deny';

const MAX_TARGET = 8_000;
/** File changes are longer than commands, and still have to be shown in full. */
const MAX_DIFF_TARGET = 64_000;
const MAX_ACTION = 200;
const SECRET_FIELD = /(api[_-]?key|token|secret|password|passwd|credential|cookie|authorization)s?$/i;

/** Make control and text-direction characters visible so a card cannot be disguised. */
export function visibleText(value: string): string {
    return value.replace(
        /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

/** A single bounded line, for titles and option labels. */
export function oneLine(value: string, max = MAX_ACTION): string {
    const line = visibleText(value.replace(/\s+/g, ' ')).trim();
    if (line.length <= max) return line;
    const chars = Array.from(line);
    return chars.length <= max ? line : `${chars.slice(0, max - 1).join('')}…`;
}

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Absent means null, undefined, an empty string or an empty list. */
function present(value: unknown): boolean {
    return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

/** Changes overwrite what is known about a tool call, but never erase it. */
export function mergeToolCall(known: AcpToolCall | undefined, changes: unknown): AcpToolCall {
    const call: Record<string, unknown> = { ...known };
    for (const [key, value] of Object.entries(record(changes))) {
        if (present(value)) call[key] = value;
    }
    return call as AcpToolCall;
}

function commandLine(command: unknown): string {
    if (typeof command === 'string') return command;
    if (!Array.isArray(command) || !command.every((part) => typeof part === 'string')) return '';
    return command.map((part: string) => (/^[\w./:=@%+-]+$/.test(part) ? part : JSON.stringify(part))).join(' ');
}

/** The changed lines between the two sides. Unchanged lines at either end are left out. */
function changedLines(path: string, oldText: string | undefined, newText: string): string {
    const before = oldText ? oldText.split('\n') : [];
    const after = newText ? newText.split('\n') : [];
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
    let end = 0;
    while (
        end < before.length - start &&
        end < after.length - start &&
        before[before.length - 1 - end] === after[after.length - 1 - end]
    ) {
        end += 1;
    }
    const removed = before.slice(start, before.length - end);
    const added = after.slice(start, after.length - end);
    const heading =
        oldText === undefined
            ? `Write ${path} (${added.length} lines)`
            : `Change ${path} at line ${start + 1} (${removed.length} removed, ${added.length} added)`;
    return [`${heading}:`, ...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)].join('\n');
}

interface Disclosure {
    target: string;
    /** `target` says what would happen, and leaves nothing out. */
    complete: boolean;
}

/** Everything the request would authorize, redacted and bounded. */
function disclose(toolCall: AcpToolCall, redact: ReturnType<typeof createRedactor>): Disclosure {
    let complete = true;
    const hidden = () => {
        complete = false;
    };
    const sections: string[] = [];
    const add = (section: string) => sections.push(visibleText(redact(section, hidden)));

    const kind = text(toolCall.kind);
    const verb = kind ? `${kind} ` : '';
    const rawInput = toolCall.rawInput;
    const input = record(rawInput);
    const rest = { ...input };
    const shownPaths = new Set<string>();

    const command = commandLine(input.command);
    if (command) {
        const cwd = text(input.cwd);
        add(cwd ? `${command}\nin ${cwd}` : command);
        delete rest.command;
        if (cwd) delete rest.cwd;
    }
    const reason = text(input.description) || text(input.reason);
    const reasonKey = text(input.description) ? 'description' : 'reason';
    if (reason) {
        delete rest[reasonKey];
    }
    let url = false;
    for (const key of ['path', 'file_path', 'url']) {
        const value = text(input[key]);
        if (!value) continue;
        add(`${verb}${key}: ${value}`);
        delete rest[key];
        if (key === 'url') url = true;
        else shownPaths.add(value);
    }
    if (reason) add(`Reason given by the agent: ${reason}`);

    const diffTexts = new Set<string>();
    let diffs = 0;
    let notes = 0;
    const content = present(toolCall.content) ? toolCall.content : [];
    for (const item of Array.isArray(content) ? content : [content]) {
        if (!item) continue;
        const block = record(item.content);
        const resource = record(block.resource);
        if (item.type === 'diff' && text(item.path) && typeof item.newText === 'string') {
            const oldText = typeof item.oldText === 'string' ? item.oldText : undefined;
            add(changedLines(item.path!, oldText, item.newText));
            shownPaths.add(item.path!);
            // Only a new file is shown whole, so only then is a copy of it redundant.
            if (oldText === undefined) diffTexts.add(item.newText);
            diffs += 1;
            continue;
        }
        const note =
            item.type === 'content'
                ? block.type === 'text'
                    ? text(block.text)
                    : block.type === 'resource_link'
                      ? text(block.uri)
                      : block.type === 'resource'
                        ? text(resource.text)
                        : ''
                : '';
        if (!note) {
            complete = false;
            add(`[${oneLine(text(item.content?.type) || text(item.type) || 'unknown', 40)} content that OR3 cannot show]`);
            continue;
        }
        // Agents often repeat the command as a note; show it once.
        const repeated = note
            .split('\n')
            .every((line) => ['', command, `$ ${command}`, reason].includes(line.trim()));
        if (repeated) continue;
        add(`Agent's note:\n${note}`);
        notes += 1;
    }

    const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
    const paths = [...new Set(locations.map((location) => text(location?.path)).filter(Boolean))];
    const unlisted = paths.filter((path) => !shownPaths.has(path));
    if (unlisted.length) add(`Affects ${verb}paths:\n${unlisted.join('\n')}`);
    else if (present(toolCall.locations) && !Array.isArray(toolCall.locations)) complete = false;
    for (const path of paths) shownPaths.add(path);

    const scalar = present(rawInput) && (typeof rawInput !== 'object' || Array.isArray(rawInput));
    const other = scalar ? rawInput : Object.keys(rest).length ? rest : undefined;
    if (other !== undefined) {
        try {
            const json = JSON.stringify(
                other,
                (key, value: unknown) => {
                    if (typeof value !== 'string') return value;
                    if (value.length > 80 && diffTexts.has(value)) return '[the text shown in the change above]';
                    if (!SECRET_FIELD.test(key)) return value;
                    if (/[;&|`$()<>{}\n]/.test(value)) complete = false;
                    return '[redacted]';
                },
                2,
            );
            add(`${sections.length ? 'Other input' : 'Input'}:\n${json}`);
        } catch {
            complete = false;
            add('[input that OR3 cannot show]');
        }
    }

    // A title, or a bare file path for something that changes it, is not enough to decide on.
    const saysWhat =
        Boolean(command) ||
        diffs > 0 ||
        other !== undefined ||
        (notes > 0 && kind !== 'edit') ||
        (shownPaths.size > 0 && ['read', 'search', 'delete'].includes(kind)) ||
        (url && kind !== 'edit' && kind !== 'execute');
    if (!saysWhat) {
        complete = false;
        const title = text(toolCall.title);
        sections.unshift('The agent did not say what this would affect.');
        if (title) add(`Agent's description:\n${title}`);
    }

    const limit = diffs ? MAX_DIFF_TARGET : MAX_TARGET;
    let target = sections.join('\n\n');
    if (target.length > limit) {
        complete = false;
        target = `${target.slice(0, limit)}\n[too long to show in full]`;
    }
    return { target, complete };
}

function declaredOptions(rawOptions: unknown[]): Array<Omit<PermissionChoice, 'selectable'>> {
    const byId = new Map<string, Omit<PermissionChoice, 'selectable'> | null>();
    for (const option of rawOptions.map(record)) {
        const { optionId, kind } = option;
        if (typeof optionId !== 'string' || typeof kind !== 'string') continue;
        if (!optionId || optionId.length > 512 || /[\x00-\x1f\x7f]/.test(optionId)) continue;
        if (optionId === SYNTHETIC_DENY_ID) continue;
        const previous = byId.get(optionId);
        // One id with two meanings could turn "once" into "always": offer neither.
        if (previous === null || (previous && previous.kind !== kind)) byId.set(optionId, null);
        else if (!previous) {
            byId.set(optionId, { optionId, kind, label: oneLine(text(option.name)) || oneLine(optionId) });
        }
    }
    return [...byId.values()].filter((option) => option !== null);
}

export function describePermission(
    toolCall: AcpToolCall,
    rawOptions: unknown,
    redact: ReturnType<typeof createRedactor> = createRedactor(),
): PermissionDescription | undefined {
    if (!Array.isArray(rawOptions)) return undefined;
    const declared = declaredOptions(rawOptions);
    if (!declared.length) return undefined;

    // A question has nothing to act on: no kind, input, location or content.
    const isQuestion =
        declared.length >= 2 &&
        declared.every((o) => o.kind === 'allow_once') &&
        ![toolCall.kind, toolCall.rawInput, toolCall.locations, toolCall.content].some(present);

    const title = text(toolCall.title);
    if (isQuestion) {
        return {
            kind: 'question',
            action: oneLine(redact(title), 500) || 'The agent has a question',
            target: '',
            options: declared.map((o) => ({ ...o, selectable: true })),
            canAllowOnce: false,
            canDeny: true,
        };
    }

    const { target, complete } = disclose(toolCall, redact);
    const options: PermissionChoice[] = declared.map((o) => ({
        ...o,
        selectable: o.kind === 'allow_once' || o.kind === 'reject_once',
    }));
    if (!options.some((o) => o.kind === 'reject_once')) {
        options.push({ optionId: SYNTHETIC_DENY_ID, label: 'Deny', kind: 'reject_once', selectable: true });
    }

    return {
        kind: 'approval',
        action: oneLine(redact(title)) || oneLine(text(toolCall.kind)) || 'The agent wants to do something',
        target,
        options,
        canAllowOnce: complete && declared.some((o) => o.kind === 'allow_once'),
        canDeny: true,
    };
}

/** The refusal to send back. Never picks a standing "always" choice. */
export function refusalOutcome(description: PermissionDescription): AcpPermissionOutcome {
    const reject =
        description.kind === 'approval'
            ? description.options.find((o) => o.kind === 'reject_once' && o.optionId !== SYNTHETIC_DENY_ID)
            : undefined;
    return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
}

/** Returns undefined when the decision is not valid for this request. */
export function decisionOutcome(
    description: PermissionDescription,
    decision: ApprovalDecision,
    selectedOptionId?: string,
): AcpPermissionOutcome | undefined {
    const selected = description.options.find((o) => o.optionId === selectedOptionId);
    if (selectedOptionId !== undefined && !selected?.selectable) return undefined;

    if (description.kind === 'question') {
        if (decision === 'deny') return { outcome: 'cancelled' };
        return decision === 'answer' && selected ? { outcome: 'selected', optionId: selected.optionId } : undefined;
    }
    if (decision === 'deny') {
        if (selected && selected.kind !== 'reject_once') return undefined;
        return refusalOutcome(description);
    }
    if (decision !== 'allow_once' || !description.canAllowOnce) return undefined;
    const allow = selected ?? description.options.find((o) => o.kind === 'allow_once');
    return allow?.kind === 'allow_once' ? { outcome: 'selected', optionId: allow.optionId } : undefined;
}
