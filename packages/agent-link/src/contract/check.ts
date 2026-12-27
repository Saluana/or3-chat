/**
 * Small checks for data from the other end. Everything here fails closed: an unknown name,
 * a missing field or an extra field is refused, never ignored.
 */
export class ProtocolError extends Error {
    readonly code = 'protocol_error';
    constructor(detail = 'Unexpected data from the other end.') {
        super(detail);
        this.name = 'ProtocolError';
    }
}

export type Check<T> = (value: unknown) => value is T;
type Shape = Record<string, Check<unknown>>;

export const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const isText = (max: number, min = 1): Check<string> =>
    (value): value is string => typeof value === 'string' && value.length >= min && value.length <= max;
export const isBoolean: Check<boolean> = (value): value is boolean => typeof value === 'boolean';
export const isCount: Check<number> = (value): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
export const isCountUpTo = (max: number): Check<number> => (value): value is number => isCount(value) && value <= max;
export const isOneOf = <const T extends string>(...allowed: T[]): Check<T> =>
    (value): value is T => allowed.includes(value as T);
/** Ids made by either end: short, and safe to put in a path or a log line. */
export const isId: Check<string> = (value): value is string =>
    typeof value === 'string' && /^[\w.:@-]{1,128}$/.test(value);
/** Bytes as unpadded base64url. */
export const isBytes = (length: number): Check<string> => {
    const characters = Math.ceil((length * 4) / 3);
    return (value): value is string => typeof value === 'string' && value.length === characters && /^[\w-]+$/.test(value);
};
/** A name someone will read before pressing Allow, so nothing that can disguise it. */
export const isShownName: Check<string> = (value): value is string =>
    typeof value === 'string' && value.length <= 80 && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
export const isListOf = <T>(check: Check<T>, max: number): Check<T[]> =>
    (value): value is T[] => Array.isArray(value) && value.length <= max && value.every(check);

/** True only when every required field is right and nothing else is there. */
export function hasShape(value: unknown, required: Shape, optional: Shape = {}): value is Record<string, unknown> {
    if (!isObject(value)) return false;
    for (const key in required) if (!Object.hasOwn(value, key) || !required[key]!(value[key])) return false;
    return Object.keys(value).every((key) =>
        Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key]!(value[key])));
}
