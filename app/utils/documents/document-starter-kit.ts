import type { Node as TipTapNode } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { MarkdownNodeSpec } from 'tiptap-markdown';
import { isAllowedDocumentHref } from './document-href';

const textMarkdown: MarkdownNodeSpec = {
    serialize(state, node, parent, index) {
        // ProseMirror writes the URL directly between < and > for an autolink.
        // Markdown escapes here become literal backslashes in the destination.
        if ('inAutolink' in state && state.inAutolink) {
            state.text((node.text ?? '').replace(/[<>\s]/gu, encodeURIComponent), false);
            return;
        }
        // Markdown parses character references in prose. Escape their leading
        // ampersand before encoding literal angle brackets.
        const text = (node.text ?? '').replace(/&(?=(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)/giu, '&amp;');
        const escaped = text.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        // A hard break begins another Markdown line inside the same paragraph.
        if (index > 0 && parent.child(index - 1).type.name === 'hardBreak') {
            state.text(state.esc(escaped, true), false);
        } else {
            state.text(escaped);
        }
    },
};

type LinkOptions = {
    isAllowedUri(url: string, context: { defaultValidate(url: string): boolean }): boolean;
    shouldAutoLink(url: string): boolean;
};

/**
 * StarterKit for every editor that produces document content.
 *
 * Link accepts tel:, sms: and ftp: by default, but saved documents reject them.
 * Applying the document policy where links are made keeps a paste from creating
 * a document that can no longer be opened.
 */
export const DocumentStarterKit = StarterKit.extend({
    addExtensions() {
        return (this.parent?.() ?? []).map((extension) => {
            if (extension.name === 'text') {
                return (extension as TipTapNode).extend({
                    addStorage() { return { ...this.parent?.(), markdown: textMarkdown }; },
                });
            }
            if (extension.name !== 'link') return extension;
            const { shouldAutoLink } = extension.options as LinkOptions;
            return extension.configure({
                isAllowedUri: (url, context) => context.defaultValidate(url) && isAllowedDocumentHref(url),
                // Pasting a URL over selected text checks only this option.
                shouldAutoLink: (url) => isAllowedDocumentHref(url) && shouldAutoLink(url),
            } satisfies LinkOptions);
        });
    },
}).configure({ heading: { levels: [1, 2, 3] } });
