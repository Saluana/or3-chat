/** UTF-8 length inside a JSON string, including escapes for lone surrogates. */
export function jsonPointBytes(point: number): number {
    if (point === 0x22 || point === 0x5c) return 2;
    if (point < 0x20) return [8, 9, 10, 12, 13].includes(point) ? 2 : 6;
    if (point < 0x80) return 1;
    if (point < 0x800) return 2;
    if (point >= 0xd800 && point <= 0xdfff) return 6;
    return point <= 0xffff ? 3 : 4;
}
