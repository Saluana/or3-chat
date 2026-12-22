// Width 1 keeps favourite-model chips hidden in compact composers.
function compactShell(prefix: string) {
    return {
        shellClass: `${prefix}-chat-shell`,
        dropperClass: `${prefix}-chat-dropper`,
        compactWidth: true,
    } as const;
}

const shells = new Map([
    ['blank', compactShell('blank2')],
    ['carbon', compactShell('carbon')],
    ['material', compactShell('m3')],
    ['liquid-glass', compactShell('liquid-glass2')],
]);

export function getComposerShell(theme: string) {
    return shells.get(theme) ?? null;
}
