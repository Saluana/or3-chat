import { PLUGIN_ICON_NAME_PATTERN } from '../../packages/plugin-sdk/src/manifest';

function httpsUrl(value: unknown): URL | undefined {
    if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://')) return;
    try {
        const url = new URL(value);
        if (!url.username && !url.password) return url;
    } catch {
        // Malformed optional links are omitted from the listing.
    }
}

function mediaUrl(value: unknown, registryOrigin?: string): string | undefined {
    if (registryOrigin && typeof value === 'string' &&
        /^\/api\/v1\/catalog\/media\/rel_[a-f0-9]{32}\/(?:icon|screenshot-[1-6])$/.test(value)) {
        return httpsUrl(`${registryOrigin}${value}`)?.href;
    }
    return httpsUrl(value)?.href;
}

export function marketplaceIcon(listing: Record<string, unknown> | undefined, registryOrigin?: string) {
    const manifestIcon = listing?.manifestIcon as { name?: unknown; url?: unknown } | undefined;
    const name = listing?.iconName ?? manifestIcon?.name;
    const glyph = (listing?.icon as { glyph?: unknown } | undefined)?.glyph;
    return {
        iconName: typeof name === 'string' && name.length <= 80 && PLUGIN_ICON_NAME_PATTERN.test(name) ? name : undefined,
        iconUrl: mediaUrl(listing?.iconUrl ?? manifestIcon?.url, registryOrigin),
        iconGlyph: typeof glyph === 'string' && glyph.length <= 16 ? glyph : undefined,
    };
}

function youtubeVideoId(value: unknown): string | undefined {
    const url = httpsUrl(value);
    if (!url || url.port) return;
    const hosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'www.youtube-nocookie.com'];
    if (url.hostname !== 'youtu.be' && !hosts.includes(url.hostname)) return;
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1)
        : url.pathname === '/watch' ? url.searchParams.get('v')
        : url.pathname.match(/^\/(?:shorts|embed)\/([\w-]+)$/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? id : undefined;
}

export function marketplaceListing(listing: Record<string, unknown> | undefined, registryOrigin?: string) {
    const screenshots = new Map<string, string>();
    const images = Array.isArray(listing?.screenshots) ? listing.screenshots : [];
    for (const image of images.slice(0, 6)) {
        const url = mediaUrl(image?.url, registryOrigin);
        if (url) screenshots.set(url, typeof image.alt === 'string' ? image.alt.trim().slice(0, 160) : '');
    }
    if (!screenshots.size && Array.isArray(listing?.screenshotUrls)) {
        for (const value of listing.screenshotUrls.slice(0, 6)) {
            const url = mediaUrl(value, registryOrigin);
            if (url) screenshots.set(url, '');
        }
    }
    const videoId = youtubeVideoId(listing?.youtubeUrl);
    return {
        screenshots: Array.from(screenshots, ([url, alt]) => ({ url, alt })),
        youtubeUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : undefined,
        youtubeEmbedUrl: videoId ? `https://www.youtube-nocookie.com/embed/${videoId}` : undefined,
        sourceUrl: httpsUrl(listing?.sourceUrl ?? listing?.sourceRepositoryUrl)?.href,
        ...marketplaceIcon(listing, registryOrigin),
    };
}

export function marketplaceReleaseNotes(release: unknown): string | undefined {
    const notes = (release as { releaseNotes?: unknown } | null)?.releaseNotes;
    return typeof notes === 'string' ? notes.trim() || undefined : undefined;
}

export function marketplaceRuntimeLabel(release: unknown): string | undefined {
    switch ((release as { runtimeKind?: unknown } | null)?.runtimeKind) {
        case 'client-only': return 'Client only';
        case 'server-only': return 'Server only';
        case 'client-server': return 'Client + server';
    }
}

export function marketplaceWorksOffline(release: unknown): boolean {
    return (release as { worksOffline?: unknown } | null)?.worksOffline === true;
}
