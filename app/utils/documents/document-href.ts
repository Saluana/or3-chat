/**
 * Shared link policy for the document editor and Document AI inserts.
 * Positive allowlist — blocks javascript:/data:/file:/blob:/ftp: etc.
 */
export function isAllowedDocumentHref(href: string): boolean {
    const trimmed = href.trim();
    if (!trimmed) return false;
    // Browsers ignore control characters around and inside a scheme, so
    // "\u0001javascript:" would otherwise pass as a relative path.
    if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return false;

    // In-document / site-relative targets without a scheme.
    if (
        trimmed.startsWith('#')
        || trimmed.startsWith('/')
        || trimmed.startsWith('./')
        || trimmed.startsWith('../')
        || trimmed.startsWith('?')
    ) {
        return true;
    }

    if (/^mailto:[^\s]+$/iu.test(trimmed)) return true;

    // Any other explicit scheme must be http(s).
    if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
        try {
            const url = new URL(trimmed);
            return url.protocol === 'http:' || url.protocol === 'https:';
        } catch {
            return false;
        }
    }

    // Scheme-less path (e.g. "docs/guide") — treat as relative.
    return !/\s/u.test(trimmed);
}

export function escapeMarkdownEntities(value: string): string {
    return value.replace(/&(?=(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)/giu, '&amp;');
}

/** Markdown decodes entities in both the destination and the optional title. */
export function markdownLinkTarget(href: string, title?: string | null): string {
    const url = escapeMarkdownEntities(href).replaceAll(' ', '%20').replace(/[()"\\]/gu, '\\$&');
    // A trailing backslash would escape the closing quote.
    return title ? url + ' "' + escapeMarkdownEntities(title).replace(/["\\]/gu, '\\$&') + '"' : url;
}
