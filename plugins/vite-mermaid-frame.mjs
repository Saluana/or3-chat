/** @returns {import('vite').Plugin} */
export function mermaidFramePlugin() {
    return {
        name: 'or3-mermaid-frame',
        enforce: 'pre',
        apply: 'build',
        load(id, options) {
            if (!id.endsWith('/mermaid-frame.mjs?url')) return;
            if (options?.ssr) return 'export default ""';
            // A real second entry shares Mermaid's chunks without importing the chat app into its frame.
            const ref = this.emitFile({ type: 'chunk', id: id.slice(0, id.indexOf('?')), name: 'mermaid-frame' });
            return `export default import.meta.ROLLUP_FILE_URL_${ref}`;
        },
    };
}
