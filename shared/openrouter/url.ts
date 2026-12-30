import { DEFAULT_OPENROUTER_BASE_URL } from '../config/constants';

export function normalizeOpenRouterBaseUrl(url: unknown): string {
    if (typeof url !== 'string') {
        return DEFAULT_OPENROUTER_BASE_URL;
    }
    const trimmed = url.trim();
    if (!trimmed) {
        return DEFAULT_OPENROUTER_BASE_URL;
    }
    try {
        const parsed = new URL(trimmed);
        const normalizedPath = parsed.pathname.replace(/\/+$/, '');
        parsed.pathname = normalizedPath || '/';
        return parsed.search || parsed.hash ? parsed.toString() : parsed.toString().replace(/\/$/, '');
    } catch {
        return DEFAULT_OPENROUTER_BASE_URL;
    }
}

export function getOpenRouterChatCompletionsUrl(baseUrl: unknown): string {
    const url = new URL(normalizeOpenRouterBaseUrl(baseUrl));
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
    return url.toString();
}

/** Custom gateways may still expose only the original Decisions endpoint. */
export function getOpenRouterDecisionsUrl(origin: string) {
    return origin + (origin === 'https://openrouter.ai' ? '/api/v1/decisions' : '/api/alpha/decisions');
}
