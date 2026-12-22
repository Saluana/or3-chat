import StarterKit from '@tiptap/starter-kit';
import { isAllowedDocumentHref } from './document-href';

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
