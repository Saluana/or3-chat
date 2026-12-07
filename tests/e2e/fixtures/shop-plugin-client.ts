import {
    PORTABLE_FILE_CHUNK, PORTABLE_FILE_GRANTS, PORTABLE_FILE_METHODS, createPortablePlugin,
    defineOr3Plugin, definePortableUi, encodePortableFileChunk, ui,
} from '@or3/plugin-sdk';
// Supplied by shop-registry.ts when it bundles each package.
import manifest from 'shop-test-manifest';

/** One small text tool. Packages that may download files can also export what was typed. */
export default createPortablePlugin(defineOr3Plugin({
    manifest,
    setup(context) {
        const canExport = context.grants.has(PORTABLE_FILE_GRANTS.download);
        let report: Uint8Array | undefined;
        let saved = '';
        const render = () => context.render(definePortableUi({
            key: 'tool',
            title: manifest.name,
            navigation: [ui.item({ id: 'tool', label: manifest.name, action: 'navigation.open:tool' })],
            nodes: [
                ui.heading(manifest.name, { level: 2 }),
                ui.textarea('body', 'Your text', { rows: 6 }),
                ui.button('save', 'Save text', 'save', { variant: 'primary' }),
                ...(saved ? [ui.text(`Saved: ${saved}`)] : []),
                ...(report ? [ui.fileDownload('report')] : []),
            ],
        }));
        context.onRequest('runtime.tools', () => []);
        context.onRequest('runtime.ui-event', ({ action, values = {} }: { action: string; values?: Record<string, unknown> }) => {
            if (action === 'save') {
                saved = String(values.body ?? '');
                if (canExport) report = new TextEncoder().encode(saved);
                render();
            }
            return { ok: true };
        });
        context.onRequest(PORTABLE_FILE_METHODS.export, ({ offset }: { offset?: number }) => {
            if (!report) throw new Error('Save the text first.');
            if (offset === undefined) return { name: 'report.txt', mimeType: 'text/plain', size: report.byteLength };
            return encodePortableFileChunk(report.subarray(offset, offset + PORTABLE_FILE_CHUNK));
        });
        render();
    },
}));
