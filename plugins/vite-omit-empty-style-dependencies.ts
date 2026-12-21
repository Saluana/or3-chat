export const unresolved = /!~\{[^}]+\}~/;

type BundleEntry =
    | { type: 'asset'; source: string | Uint8Array }
    | { type: 'chunk'; viteMetadata?: { importedCss: Set<string>; importedAssets: Set<string> } };

// This pre-hook runs before Vite strips its CSS hash markers and generates
// preload lists. Remove empty styles from both preload metadata and output.
export function pruneEmptyStyles(bundle: Record<string, BundleEntry>) {
    const empty = new Set<string>();
    for (const [file, asset] of Object.entries(bundle)) {
        if (asset.type !== 'asset' || !file.endsWith('.css')) continue;
        const css = typeof asset.source === 'string' ? asset.source : new TextDecoder().decode(asset.source);
        if (!css.replace(/\/\*\$vite\$:\d+\*\//g, '').trim()) empty.add(file);
    }
    for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.viteMetadata) continue;
        const { importedAssets, importedCss } = chunk.viteMetadata;
        for (const file of importedAssets) {
            if (unresolved.test(file)) importedAssets.delete(file);
        }
        for (const file of importedCss) {
            if (!empty.has(file)) continue;
            importedCss.delete(file);
            delete bundle[file];
        }
    }
}
