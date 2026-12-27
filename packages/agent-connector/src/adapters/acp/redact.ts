/** Scrub secrets from anything taken from an agent process before it is kept or shown. */

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)/i;

const PATTERNS: Array<[RegExp, string]> = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]'],
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
    [/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted]'],
    [/\b(gh[pousr]_|github_pat_|xox[abprs]-)[A-Za-z0-9_-]{8,}/g, '[redacted]'],
    [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
    [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]'],
    [/(\w+:\/\/)[^\s/:@]+:[^\s/@]+@/g, '$1[redacted]@'],
    [
        /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer\b|Basic\b)[^\s"',;&]{4,}/gi,
        '$1[redacted]',
    ],
];

/**
 * Did a redaction remove something that could be part of a command? A secret
 * value never carries shell syntax, and a real key block is only base64 lines.
 */
function couldHideAction(match: string): boolean {
    if (match.startsWith('-----BEGIN')) {
        const lines = match.split(/\r?\n|\\n/);
        return !(
            lines.length >= 3 &&
            match.includes('-----END') &&
            lines.slice(1, -1).every((line) => /^\s*([A-Za-z0-9+/=]*|[A-Za-z-]+: .*)\s*$/.test(line))
        );
    }
    // `token: ~/Documents` or `secret=../..` is a target, not a secret.
    const pathLike = /^([A-Za-z_-]+["']?\s*[:=]\s*["']?)?(?!\/\/)(\.*\/|~)|\/\.\./;
    return /[;&|`$()<>{}]/.test(match) || pathLike.test(match);
}

/** `onUnsafe` fires when the removed text might have been more than a secret. */
export function createRedactor(
    env: Record<string, string | undefined> = {},
): (text: string, onUnsafe?: () => void) => string {
    const literals = Object.entries(env)
        .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === 'string' && value.length >= 6)
        .map(([, value]) => value as string)
        .sort((a, b) => b.length - a.length);
    return (text, onUnsafe) => {
        let result = text;
        for (const literal of literals) {
            if (onUnsafe && result.includes(literal) && couldHideAction(literal)) onUnsafe();
            result = result.split(literal).join('[redacted]');
        }
        for (const [pattern, replacement] of PATTERNS) {
            result = result.replace(pattern, (match: string, ...groups: unknown[]) => {
                if (onUnsafe && couldHideAction(match)) onUnsafe();
                return replacement.replace('$1', typeof groups[0] === 'string' ? groups[0] : '');
            });
        }
        return result;
    };
}
