/** Limit simultaneous file reads while preserving the caller's order.
 * Stop starting reads after another worker fails. */
export async function readBounded<T, R>(
    items: readonly T[],
    read: (item: T) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            try {
                results[i] = await read(items[i]!);
            } catch (error) {
                next = items.length;
                throw error;
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
    return results;
}
