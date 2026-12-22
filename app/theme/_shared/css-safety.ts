export const THEME_TOKEN_KEY = /^[a-zA-Z][a-zA-Z0-9-]*$/;

/** Split only top-level commas so each branch can be scoped independently. */
export function themeSelectorBranches(selector: string): string[] | null {
    if (/[{};@<\x00-\x1f]|\/\*|\*\//.test(selector)) return null;
    return balancedParts(selector);
}

function balancedParts(input: string): string[] | null {
    const parts: string[] = [];
    const closing: string[] = [];
    let quote = '';
    let start = 0;
    for (let i = 0; i < input.length; i++) {
        const char = input[i]!;
        if (char === '\\') {
            if (++i === input.length) return null;
        } else if (quote) {
            if (char === quote) quote = '';
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '(' || char === '[') {
            closing.push(char === '(' ? ')' : ']');
        } else if (char === ')' || char === ']') {
            if (closing.pop() !== char) return null;
        } else if (char === ',' && !closing.length) {
            parts.push(input.slice(start, i).trim());
            start = i + 1;
        }
    }
    parts.push(input.slice(start).trim());
    return !quote && !closing.length && parts.every(Boolean) ? parts : null;
}

export function isSafeCssValue(value: unknown): value is string {
    return typeof value === 'string' &&
        !/[;{}<>@\\\x00-\x1f]|\/\*|\*\/|expression\s*\(|javascript:|url\s*\(/i.test(value) &&
        balancedParts(value) !== null;
}
