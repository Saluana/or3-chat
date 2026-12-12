/** Anyone may use the plugin, but a site may not charge for it. */
export const FREE_TO_USERS_LICENSE = 'LicenseRef-OR3-Free-To-Users-1.0';

export type ChargeRule = 'allowed' | 'must-be-free' | 'needs-confirmation';

const OPEN_SOURCE = new Set(
    [
        '0BSD', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause',
        'BSL-1.0', 'EPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later',
        'ISC', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MIT',
        'MPL-2.0', 'Unlicense', 'Zlib',
        // Older SPDX spellings that published plugins still use.
        ...['AGPL-3.0', 'GPL-2.0', 'GPL-3.0', 'LGPL-2.1', 'LGPL-3.0'].flatMap((id) => [id, `${id}+`]),
    ].map((id) => id.toLowerCase())
);
const FREE_TO_USERS = FREE_TO_USERS_LICENSE.toLowerCase();
const MAX_ALTERNATIVES = 32;

const tokenize = (expression: string) => expression.match(/\(|\)|[^\s()]+/g) ?? [];

/** Each alternative is the list of licenses that apply together. Null when unreadable. */
function parse(expression: string): string[][] | null {
    const tokens = tokenize(expression);
    let position = 0;

    function operand(): string[][] | null {
        const token = tokens[position++];
        if (token === '(') {
            const inner = either();
            return inner && tokens[position++] === ')' ? inner : null;
        }
        if (!token || [')', 'AND', 'OR', 'WITH'].includes(token)) return null;
        if (tokens[position] !== 'WITH') return [[token]];
        const exception = tokens[position + 1];
        position += 2;
        return exception && !['(', ')', 'AND', 'OR', 'WITH'].includes(exception)
            ? [[`${token} WITH ${exception}`]]
            : null;
    }
    function both(): string[][] | null {
        let left = operand();
        while (left && tokens[position] === 'AND') {
            position += 1;
            const right = operand();
            if (!right || left.length * right.length > MAX_ALTERNATIVES) return null;
            left = left.flatMap((a) => right.map((b) => [...new Set([...a, ...b])]));
        }
        return left;
    }
    function either(): string[][] | null {
        const left = both();
        if (!left) return null;
        while (tokens[position] === 'OR') {
            position += 1;
            const right = both();
            if (!right || left.length + right.length > MAX_ALTERNATIVES) return null;
            left.push(...right);
        }
        return left;
    }

    const result = either();
    return result && position === tokens.length ? result : null;
}

const label = (licenses: readonly string[]) => licenses.join(' AND ');

/** The choices a developer offers, or null when the expression cannot be read. */
export function licenseAlternatives(expression: string): string[] | null {
    const parsed = parse(expression);
    return parsed && [...new Set(parsed.map(label))];
}

function ruleFor(licenses: readonly string[]): ChargeRule {
    const ids = licenses.map((id) => id.toLowerCase());
    if (ids.some((id) => id.split(' ')[0] === FREE_TO_USERS)) return 'must-be-free';
    return ids.every((id) => OPEN_SOURCE.has(id)) ? 'allowed' : 'needs-confirmation';
}

/** Whether a site may charge, including by limiting the plugin to a paid plan. */
export function chargeRule(expression: string, selectedAlternative?: string): ChargeRule {
    const alternatives = parse(expression);
    if (!alternatives) {
        return tokenize(expression).some((token) => token.toLowerCase() === FREE_TO_USERS)
            ? 'must-be-free'
            : 'needs-confirmation';
    }
    // No choice avoids a term that every alternative contains.
    if (alternatives.every((entry) => ruleFor(entry) === 'must-be-free')) return 'must-be-free';
    if (new Set(alternatives.map(label)).size === 1) return ruleFor(alternatives[0]!);
    const chosen = alternatives.find((entry) => label(entry) === selectedAlternative);
    return chosen ? ruleFor(chosen) : 'needs-confirmation';
}
