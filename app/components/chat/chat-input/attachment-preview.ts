import type { LargeTextBlock, UploadedImage } from './types';

function makeId() {
    return Math.random().toString(36).slice(2, 9);
}

export function makePreviewUrl(file: File): string {
    try {
        return URL.createObjectURL(file);
    } catch {
        return '';
    }
}

export function releaseAttachment(attachment: UploadedImage) {
    try {
        if (attachment.url && attachment.url.startsWith('blob:')) {
            URL.revokeObjectURL(attachment.url);
        }
    } catch {
        // noop
    }
}

export function textBlock(text: string): LargeTextBlock;
export function textBlock(text: string, minimumWords: number): LargeTextBlock | undefined;
export function textBlock(text: string, minimumWords = 0): LargeTextBlock | undefined {
    const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount < minimumWords) return;
    const previewFull = text.slice(0, 800).trim();
    return {
        id: makeId(), text, wordCount, previewFull,
        preview: previewFull.split(/\s+/).slice(0, 12).join(' ') + (wordCount > 12 ? '…' : ''),
    };
}

// Prefer editable text to a screenshot of the same selection. File managers
// can include one filename per line alongside the clipboard files.
export function clipboardDraft(event: ClipboardEvent, minimumWords: number) {
    const data = event.clipboardData;
    const text = data?.getData('text/plain') ?? '';
    // Some clipboards expose files only through FileList, or return null
    // from getAsFile(). Never attach both representations of the same file.
    const files = data?.files;
    const items = files?.length
        ? Array.from(files, file => ({ type: file.type, file }))
        : Array.from(data?.items ?? [], item => ({ type: item.type, file: item.getAsFile() }));
    const names = new Set(items.map(item => item.file?.name.normalize()));
    const onlyNames = text.split(/[\r\n]+/).every(line => !line.trim() || names.has(line.trim().normalize()));
    return {
        items: onlyNames ? items : [],
        block: text ? textBlock(text, minimumWords) : undefined,
    };
}
