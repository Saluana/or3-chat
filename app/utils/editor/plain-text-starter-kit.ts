import type { StarterKitOptions } from '@tiptap/starter-kit';

/**
 * StarterKit options for editors whose content is sent as plain text. Marks
 * would be lost on send, and links would navigate when clicked while editing.
 */
export const PLAIN_TEXT_STARTER_KIT: Partial<StarterKitOptions> = {
    link: false,
    underline: false,
    bold: false,
    italic: false,
    strike: false,
    code: false,
    blockquote: false,
    heading: false,
    bulletList: false,
    orderedList: false,
    codeBlock: false,
    horizontalRule: false,
    dropcursor: false,
    gapcursor: false,
};
