import { type Check } from '../contract/check.ts';

/** Where a linked page lives. Browsers only offer passkeys and safe keys to https pages and to this computer itself. */
export const isLinkOrigin: Check<string> = (value): value is string => {
    if (typeof value !== 'string' || value.length > 200 || !URL.canParse(value)) return false;
    const url = new URL(value);
    return url.origin === value && (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
};
