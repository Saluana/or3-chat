function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, child]) => [key, canonicalize(child)])
    );
}

export function toolSchemaEquals(left: unknown, right: unknown): boolean {
    return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

export function toolDefinitionEquals(left: unknown, right: unknown): boolean {
    const providerVisible = (value: unknown): unknown => {
        if (!value || typeof value !== 'object') return value;
        const definition = value as Record<string, unknown>;
        return { type: definition.type, function: definition.function };
    };
    return toolSchemaEquals(providerVisible(left), providerVisible(right));
}

export function snapshotToolDefinitions<T>(definitions: T[] | undefined): T[] | undefined {
    if (!definitions?.length) return undefined;
    return structuredClone(definitions);
}

/** Read the host-only flag captured from the registration's explicit side-effect policy. */
export function isReadOnlyTool(definition: { ui?: object } | undefined): boolean {
    const ui = definition?.ui;
    return !!ui && 'readOnly' in ui && ui.readOnly === true;
}
