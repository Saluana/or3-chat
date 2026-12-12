import { getIcon } from '@iconify/vue';
import { getCachedIconCSS } from '@nuxt/icon/runtime/components/css-cache.js';
import { insertIconStyle } from '@nuxt/icon/runtime/components/style-order.js';
import { codeLineNumber } from './highlight-worker-pool';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, character => entities[character]!);

export const codeBlockClass = 'group rounded-md border bg-gray-50 dark:bg-gray-800 overflow-hidden';
export const codeHeaderClass = 'flex items-center justify-between text-xs px-2 py-1 border-b border-gray-200 dark:border-gray-700 bg-gray-100 dark:bg-gray-900 gap-2';
export const codeLanguageClass = 'px-1 py-0.5 rounded bg-gray-200 dark:bg-gray-700 font-mono text-[10px] leading-none tracking-wide';
export const codeActionsClass = 'flex items-center gap-1';
export const codeButtonClass = 'opacity-80 hover:opacity-100 p-1 rounded bg-gray-200 dark:bg-gray-700 transition-opacity flex items-center justify-center';
export const codeBodyClass = 'px-4 py-3 overflow-x-auto';
export const CODE_COPIED_MS = 2000;

const downloadExtensions: Record<string, string> = {
    javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', json: 'json', vue: 'vue',
    html: 'html', css: 'css', md: 'md', markdown: 'md', sh: 'sh', bash: 'sh',
    py: 'py', python: 'py', go: 'go', rust: 'rs', rs: 'rs',
};

export async function copyCodeToClipboard(code: string) {
    if (!code) return false;
    try {
        await navigator.clipboard.writeText(code);
        return true;
    } catch {
        return false;
    }
}

export function downloadCodeFile(code: string, language: string) {
    if (!code) return;
    const key = language.toLowerCase();
    const extension = Object.hasOwn(downloadExtensions, key) ? downloadExtensions[key] : 'txt';
    const link = document.createElement('a');
    let url: string | undefined;
    try {
        url = URL.createObjectURL(new Blob([code], { type: 'text/plain;charset=utf-8' }));
        link.href = url;
        link.download = `file.${extension}`;
        document.body.appendChild(link);
        link.click();
    } catch {
        // The browser may restrict downloads.
    } finally {
        link.remove();
        if (url) URL.revokeObjectURL(url);
    }
}

export function installDualThemeStyles(document: Document) {
    const id = 'streamdown-dual-theme-styles';
    if (document.getElementById(id)) return;
    const style = document.createElement('style');
    style.id = id;
    const declarations = `{
        color: var(--shiki-dark) !important;
        font-style: var(--shiki-dark-font-style) !important;
        font-weight: var(--shiki-dark-font-weight) !important;
        text-decoration: var(--shiki-dark-text-decoration) !important;
    }`;
    style.textContent = `
        html.dark .shiki-themes, html.dark .shiki-themes span ${declarations}
        @media (prefers-color-scheme: dark) {
            html:not(.light) .shiki-themes, html:not(.light) .shiki-themes span ${declarations}
        }
    `;
    document.head.appendChild(style);
}

const copyIconPath = 'M6 6h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2M16 2H4a2 2 0 0 0-2 2v12';
const copiedIconPath = 'm20 6-11 11-5-5';
const downloadIconPath = 'M12 3v12m-5-5 5 5 5-5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4';

export interface CodeIcons {
    copy?: string;
    copied?: string;
    download?: string;
}

export function installCodeIconStyle(name: string, prefix: string, layer?: string) {
    if (!/^[a-z\d]+(?:-[a-z\d]+)*:[a-z\d]+(?:-[a-z\d]+)*$/.test(name) || !/^[\w-]*$/.test(prefix)) return;
    const className = prefix + name;
    const id = `or3-code-icon-${className}`;
    if (document.getElementById(id)) return className;
    // Theme bundles register Iconify data before activation. Install CSS for the
    // static controls directly, including glyphs no other UIcon has loaded yet.
    const icon = getIcon(name);
    if (!icon) return;
    const css = getCachedIconCSS(icon, `:where([data-or3-code-icon][class~="${className}"])`);
    const style = document.createElement('style');
    style.id = id;
    style.textContent = layer ? `@layer ${layer} { ${css} }` : css;
    insertIconStyle(style, document.head, layer);
    if (!style.sheet?.cssRules.length) {
        style.remove();
        return;
    }
    return className;
}

const codeIconClasses = (className: string) => `iconify ${className} h-4 w-4`;

function codeIconHtml(path: string, className?: string) {
    return className
        ? `<span class="${escapeHtml(codeIconClasses(className))}" data-or3-code-icon aria-hidden="true"></span>`
        : `<svg class="h-4 w-4" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
}

export function setCodeCopyState(button: HTMLButtonElement, copied: boolean, icons?: CodeIcons) {
    const path = copied ? copiedIconPath : copyIconPath;
    const className = copied ? icons?.copied : icons?.copy;
    const icon = button.firstElementChild;
    if (className && icon?.hasAttribute('data-or3-code-icon')) icon.setAttribute('class', codeIconClasses(className));
    else if (!className && icon?.matches('svg')) icon.firstElementChild?.setAttribute('d', path);
    else if (icon) icon.outerHTML = codeIconHtml(path, className);
    const label = button.querySelector('.sr-only');
    if (label) label.textContent = copied ? 'Copied' : 'Copy';
}

export interface CodeButtonOptions {
    hideCopy?: boolean;
    hideDownload?: boolean;
    icons?: CodeIcons;
}

export function highlightedCodeBlockHtml(language: string, html: string, index: number, options: CodeButtonOptions) {
    const label = language ? `<span class="${codeLanguageClass}" data-streamdown="code-lang">${escapeHtml(language)}</span>`
        : '<span class="h-4" data-streamdown="code-lang-empty"></span>';
    const button = (action: 'copy' | 'download', text: string, path: string, title = '') =>
        `<button type="button" class="${codeButtonClass}" data-streamdown="${action}-button" data-or3-code-index="${index}" aria-live="polite"${title}>`
        + codeIconHtml(path, options.icons?.[action])
        + `<span class="sr-only">${text}</span></button>`;
    const download = options.hideDownload ? '' : button('download', 'Download', downloadIconPath, ' title="Download code"');
    const copy = options.hideCopy ? '' : button('copy', 'Copy', copyIconPath);
    return `<div class="${codeBlockClass}" data-streamdown="code-block">`
        + `<div class="${codeHeaderClass}" data-streamdown="code-block-header">${label}`
        + `<div class="${codeActionsClass}" data-streamdown="code-actions">${download}${copy}</div></div>`
        + `<div class="${codeBodyClass}" data-streamdown="code-body">${html}</div></div>`;
}

function plainLineHtml(line: string, number?: number) {
    return `<span class="line">${number === undefined ? '' : codeLineNumber(number)}${escapeHtml(line)}</span>`;
}

export function plainCodeHtml(code: string, language: string, numbered: boolean, selectable: boolean) {
    const languageClass = language ? `language-${escapeHtml(language)}` : '';
    const preClass = [languageClass, selectable ? '' : 'select-none'].filter(Boolean).join(' ');
    const lines = code.split('\n').map((line, index) => plainLineHtml(line, numbered ? index + 1 : undefined)).join('\n');
    return `<pre data-streamdown="pre"${preClass ? ` class="${preClass}"` : ''}><code data-streamdown="code"${languageClass ? ` class="${languageClass}"` : ''}>${lines}</code></pre>`;
}

export function appendPlainCode(body: HTMLElement, previous: string, code: string, numbered: boolean) {
    const codeElement = body.querySelector('pre > code');
    const lastLine = codeElement?.lastElementChild;
    if (!codeElement || !lastLine?.classList.contains('line')) return false;

    const [tail, ...lines] = code.slice(previous.length).split('\n');
    if (tail) lastLine.append(tail);
    if (lines.length) {
        const lastNumber = numbered ? Number(lastLine.firstElementChild?.textContent) : 0;
        const html = lines.map((line, index) => plainLineHtml(line, numbered ? lastNumber + index + 1 : undefined)).join('\n');
        codeElement.insertAdjacentHTML('beforeend', '\n' + html);
    }
    return true;
}

export function replaceCodeHtml(body: HTMLElement, html: string) {
    const document = body.ownerDocument;
    const selection = document.getSelection();
    if (!selection?.rangeCount || (!body.contains(selection.anchorNode) && !body.contains(selection.focusNode))) {
        body.innerHTML = html;
        return;
    }

    // Preserve both endpoints and selection direction when syntax spans change.
    const position = (node: Node, offset: number): [Node, number] => {
        if (!body.contains(node)) return [node, offset];
        const range = document.createRange();
        range.selectNodeContents(body);
        range.setEnd(node, offset);
        return [body, range.toString().length];
    };
    const anchor = position(selection.anchorNode!, selection.anchorOffset);
    const focus = position(selection.focusNode!, selection.focusOffset);
    body.innerHTML = html;

    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const restore = ([node, offset]: [Node, number]): [Node, number] => {
        if (node !== body) return [node, offset];
        walker.currentNode = body;
        let last = body as Node;
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const length = text.nodeValue?.length ?? 0;
            if (offset <= length) return [text, offset];
            offset -= length;
            last = text;
        }
        return [last, last.nodeValue?.length ?? 0];
    };
    selection.setBaseAndExtent(...restore(anchor), ...restore(focus));
}
