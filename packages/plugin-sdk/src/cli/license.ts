// Keep in sync with or3-marketplace/shared/validation/license.ts. The SDK ships standalone.
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;
const MAX_TOKENS = 64;

/**
 * Accept a bounded SPDX expression: identifiers, `AND`/`OR`/`WITH` and balanced
 * parentheses. An expression may not start or end with an operator, and `WITH`
 * must join two identifiers.
 */
export function isSpdxExpression(value: unknown, maxLength = 128): boolean {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxLength) return false;
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;

    const tokens = trimmed.match(/\(|\)|[^\s()]+/g) ?? [];
    if (tokens.length === 0 || tokens.length > MAX_TOKENS) return false;

    let depth = 0;
    let expectOperand = true;
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index] as string;

        if (token === '(') {
            if (!expectOperand) return false;
            depth += 1;
            continue;
        }

        if (token === ')') {
            if (expectOperand || depth === 0) return false;
            depth -= 1;
            continue;
        }

        if (token === 'WITH') {
            if (expectOperand) return false;
            const next = tokens[index + 1];
            if (!next || next === '(' || next === ')' || next === 'WITH') return false;
            if (!IDENTIFIER.test(next)) return false;
            if (next === 'AND' || next === 'OR') return false;
            index += 1;
            continue;
        }

        if (token === 'AND' || token === 'OR') {
            if (expectOperand) return false;
            expectOperand = true;
            continue;
        }

        if (!IDENTIFIER.test(token)) return false;
        if (!expectOperand) return false;
        expectOperand = false;
    }

    return depth === 0 && !expectOperand;
}
