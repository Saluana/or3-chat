import { vi } from 'vitest';

// jsdom never finishes decoding blob URLs. Deliver the expected browser
// event, leaving byte classification, hashing and persistence untouched.
export function stubImageDecoder(size: { width: number; height: number } | 'error') {
    vi.stubGlobal('Image', class {
        naturalWidth = size === 'error' ? 0 : size.width;
        naturalHeight = size === 'error' ? 0 : size.height;
        onload?: () => void;
        onerror?: () => void;
        private url = '';
        get src() { return this.url; }
        set src(url: string) {
            this.url = url;
            if (url) queueMicrotask(() => size === 'error' ? this.onerror?.() : this.onload?.());
        }
    });
}
