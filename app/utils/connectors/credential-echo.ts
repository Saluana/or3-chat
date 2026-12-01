/** Inspect unprojected JSON fields, including keys in schemas and encoded URLs. */
export function containsConnectorKey(value: unknown, key?: string): boolean {
    if (!key) return false;
    const pending = [value];
    while (pending.length) {
        const field = pending.pop();
        if (typeof field === 'string') {
            let decoded = field;
            if (decoded.includes(key)) return true;
            // Bearer keys are ASCII. Decode partial and nested URL escapes
            // without letting unrelated malformed escapes hide the key.
            const asciiEscape = /%([0-7][\da-f])/gi;
            for (let depth = 0; depth < 4; depth++) {
                const next = decoded.replace(asciiEscape, (_, hex: string) =>
                    String.fromCharCode(Number.parseInt(hex, 16)));
                if (next === decoded) break;
                if (next.includes(key)) return true;
                decoded = next;
            }
            // Another pass could still expose the key. Withhold this field.
            if (asciiEscape.test(decoded)) return true;
        } else if (Array.isArray(field)) {
            for (const child of field) pending.push(child);
        } else if (field && typeof field === 'object') {
            for (const [name, child] of Object.entries(field)) {
                pending.push(name, child);
            }
        }
    }
    return false;
}
