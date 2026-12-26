/**
 * Bound work before serializing for a validator. Flat, completed records can
 * be copied independently while sharing their immutable result strings.
 * Nested activity, pending work and larger lists keep the full wire format.
 */
export function canReusePollTools(calls: readonly ({ status: string; result?: string } | null)[]): boolean {
    if (calls.length > 16 || !calls.some(call => typeof call?.result === 'string' && call.result.length >= 4096))
        return false;

    let remaining = 256 * 1024;
    for (const call of calls) {
        if (call?.status !== 'complete') return false;
        for (const [key, value] of Object.entries<unknown>(call)) {
            if (value !== null && typeof value === 'object') return false;
            remaining -= key.length + (typeof value === 'string' ? value.length : 1);
            if (remaining < 0) return false;
        }
    }
    return true;
}
