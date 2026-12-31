export type CliFlags = Record<string, string | boolean | undefined>;

// Both CLIs accept --key value and bare switches, with the last occurrence winning.
export function parseFlags(args: string[]) {
    const rest: string[] = [];
    const flags: CliFlags = {};
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        if (!arg.startsWith('--')) {
            rest.push(arg);
            continue;
        }
        const next = args[index + 1];
        const hasValue = next && !next.startsWith('--');
        flags[arg.slice(2)] = hasValue ? next : true;
        if (hasValue) index++;
    }
    return { rest, flags };
}

export function toStringFlag(flags: CliFlags, key: string): string | undefined {
    const value = flags[key];
    return typeof value === 'string' ? value : undefined;
}

export function toBooleanFlag(flags: CliFlags, key: string): boolean {
    return flags[key] === true;
}
