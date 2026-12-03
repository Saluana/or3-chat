let lucideNames: Promise<ReadonlySet<string>> | undefined;

/**
 * Keep a manifest icon name only when the host's own Lucide bundle has it, so
 * rendering never falls back to a remote icon API. Unknown names use the
 * host's default plugin icon.
 */
export async function bundledPluginIconName(name: string | undefined): Promise<string | undefined> {
    if (name === undefined) return undefined;
    lucideNames ??= import('@iconify-json/lucide').then(({ icons }) => new Set(Object.keys(icons.icons)));
    return (await lucideNames).has(name.slice('lucide:'.length)) ? name : undefined;
}
