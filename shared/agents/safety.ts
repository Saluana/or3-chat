/** Small guards for connector-provided values that reach the DOM. */

/** Only the host's own loopback dashboard may be opened from the UI. */
export function safeLocalDashboardUrl(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
    if (url.username || url.password) return null;
    return url.toString();
}

/** QR codes are inline images from the connector; never a remote fetch. */
export function safeQrImage(value: unknown): string | null {
    return typeof value === 'string' && /^data:image\/(png|svg\+xml)[;,]/.test(value)
        ? value
        : null;
}

export function formatMatchCode(code: string): string {
    const digits = code.replace(/\s|-/g, '');
    return /^\d{6}$/.test(digits) ? `${digits.slice(0, 3)}-${digits.slice(3)}` : code;
}
