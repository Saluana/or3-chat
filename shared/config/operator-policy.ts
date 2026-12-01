// Nitro receives runtime overrides on process startup. Nuxt serializes the
// public subset in the page before loading client modules, including on SSR.
type Values = Record<string, number | string>;
declare const __OR3_BUILD_POLICY__: Values;
const built = typeof __OR3_BUILD_POLICY__ === 'undefined' ? {} : __OR3_BUILD_POLICY__;
function settings(): Values {
    if ('window' in globalThis) {
        const payload = globalThis as unknown as {
            __NUXT__?: { config?: { public?: { operatorPolicy?: Values } } };
        };
        return payload.__NUXT__?.config?.public?.operatorPolicy ?? built;
    }
    if (typeof process !== 'undefined' && process.env?.OR3_RESOLVED_POLICY) {
        return JSON.parse(process.env.OR3_RESOLVED_POLICY) as Values;
    }
    return built;
}
const values = settings();
export function policyNumber(key: string, fallback: number): number {
    const value = values[key];
    return typeof value === 'number' ? value : fallback;
}
export function policyString(key: string, fallback: string): string {
    const value = values[key];
    return typeof value === 'string' ? value : fallback;
}
