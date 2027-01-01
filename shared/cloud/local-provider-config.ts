// Shared by source setup and server startup. Never include a rejected value
// in an error message because PostgreSQL URLs can contain credentials.
export function localProviderEndpoint(value: string | undefined, role: 'database' | 'api') {
    const url = URL.parse(value?.trim() ?? '');
    if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || url.hash || url.search) return null;
    if (role === 'database') {
        return ['postgres:', 'postgresql:'].includes(url.protocol) ? url : null;
    }
    return ['http:', 'https:'].includes(url.protocol) && !url.username
        && !url.password && url.pathname === '/' ? url : null;
}

export function validLocalBucket(value: string | undefined) {
    return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value?.trim() ?? '');
}

// The CLI fixtures and recovery tool always use localProviderEndpoint directly.
// Enabling TLS for one service must not expand the other service's trust boundary.
export function providerEndpoint(
    value: string | undefined,
    role: 'database' | 'api',
    mode = 'local',
) {
    if (mode === 'local') return localProviderEndpoint(value, role);
    if (mode !== 'tls') return null;
    const url = URL.parse(value?.trim() ?? '');
    // Require one DNS name for verified TLS. Reject URL parameters, including
    // driver options that can change the host or turn off certificate checks.
    if (!url || url.search || url.hash || url.hostname.length > 253 ||
        !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
        !/[a-z]/i.test(url.hostname) || url.hostname.toLowerCase() === 'localhost') return null;
    if (role === 'api') {
        return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' ? url : null;
    }
    return ['postgres:', 'postgresql:'].includes(url.protocol) && url.username && url.password &&
        /^\/[a-zA-Z0-9_-]+$/.test(url.pathname) ? url : null;
}
