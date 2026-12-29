import * as pdfjs from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import mammoth from 'mammoth';
import { unzipSync, zipSync } from 'fflate';

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
self.onmessage = async (
    event: MessageEvent<{ bytes: ArrayBuffer; name: string; maxText?: number; maxPages?: number; maxInputMiB?: number }>,
) => {
    const { bytes, name, maxText = 2 * 1024 * 1024, maxPages = 200, maxInputMiB = 20 } = event.data;
    let text = '';
    let partial = false;
    const locations: Array<{ label: string; start: number; end: number }> = [];
    let textBytes = 0;
    const append = (label: string, value: string) => {
        const start = text.length;
        const encoded = new TextEncoder().encode(value);
        const remaining = maxText - textBytes;
        const bounded = new TextDecoder().decode(
            encoded.slice(0, Math.max(0, remaining)),
            { stream: encoded.length > remaining },
        );
        text += bounded;
        // Count source bytes even when the decoder withholds a split character.
        // Later pages or paragraphs must not fill that gap in the prefix.
        textBytes += Math.min(encoded.length, remaining);
        if (encoded.length > remaining) partial = true;
        if (locations.length < 1000)
            locations.push({ label, start, end: text.length });
    };
    try {
        if (bytes.byteLength > maxInputMiB * 1024 * 1024)
            throw new Error(`Extractable uploads are limited to ${maxInputMiB} MiB.`);
        if (/\.pdf$/i.test(name)) {
            const task = pdfjs.getDocument({
                data: new Uint8Array(bytes),
                disableFontFace: true,
                useSystemFonts: true,
            });
            try {
                const document = await task.promise;
                let pagesRead = 0;
                for (
                    let pageNumber = 1;
                    pageNumber <= Math.min(document.numPages, maxPages) &&
                    textBytes < maxText;
                    pageNumber++
                ) {
                    const page = await document.getPage(pageNumber);
                    const content = await page.getTextContent();
                    // PDF.js supplies spaces, including separate space runs.
                    // A font change can split a single word or amount.
                    const value = content.items
                        .map((item) =>
                            'str' in item
                                ? item.str + (item.hasEOL ? '\n' : '')
                                : '',
                        )
                        .join('')
                        .trim();
                    if (!value) partial = true;
                    append(`Page ${pageNumber}`, value + '\n\n');
                    pagesRead++;
                    page.cleanup();
                }
                if (pagesRead < document.numPages) partial = true;
            } finally {
                await task.destroy();
            }
            if (!text.trim())
                throw new Error('No readable text. This PDF may require OCR.');
        } else if (/\.docx$/i.test(name)) {
            // Give Mammoth a validated, bounded XML archive, never the raw upload.
            // Raw-text extraction does not need embedded media or external targets.
            let expanded = 0;
            let entries = 0;
            const media = { found: false };
            const xml = unzipSync(new Uint8Array(bytes), {
                filter(file) {
                    if (/^word\/media\//i.test(file.name) && !file.name.endsWith('/'))
                        media.found = true;
                    if (++entries > 1000)
                        throw new Error(
                            'This document contains too many archive entries.',
                        );
                    expanded += file.originalSize;
                    if (expanded > 40 * 1024 * 1024)
                        throw new Error(
                            'This document expands beyond the extraction limit.',
                        );
                    return /(?:\.xml|\.rels)$/i.test(file.name);
                },
            });
            if (
                Object.values(xml).reduce(
                    (size, value) => size + value.byteLength,
                    0,
                ) >
                40 * 1024 * 1024
            )
                throw new Error(
                    'This document expands beyond the extraction limit.',
                );
            const bounded = zipSync(xml);
            const result = await mammoth.extractRawText({
                arrayBuffer: bounded.buffer.slice(
                    bounded.byteOffset,
                    bounded.byteOffset + bounded.byteLength,
                ) as ArrayBuffer,
            });
            if (!result.value.trim()) throw new Error('No readable text. This DOCX may contain images or require OCR.');
            partial = media.found || result.messages.some(
                (message: { type: string }) =>
                    message.type === 'warning' || message.type === 'error',
            );
            // Mammoth terminates every paragraph, including the last. Remove
            // one terminator before splitting so real blank paragraphs survive.
            for (const [index, paragraph] of result.value
                .replace(/\n\n$/u, '')
                .split(/\n\n/)
                .entries()) {
                if (textBytes >= maxText) {
                    partial = true;
                    break;
                }
                append(`Paragraph ${index + 1}`, paragraph + '\n\n');
            }
        } else if (/\.(txt|md|csv)$/i.test(name)) {
            const limited = bytes.slice(0, maxText);
            text = new TextDecoder('utf-8', { fatal: true }).decode(limited, {
                stream: bytes.byteLength > maxText,
            });
            partial = bytes.byteLength > maxText;
        } else
            throw new Error('Text extraction is unavailable for this format.');
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text))
            throw new Error('The extracted text contains binary data.');
        self.postMessage({ ok: true, text, partial, locations });
    } catch (error) {
        self.postMessage({
            ok: false,
            error:
                error instanceof Error ? error.message : 'Extraction failed.',
        });
    }
};
