import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ICONS, type IconToken } from '~/config/icon-tokens';
import blankIcons from '../../blank/icons.config';
import blankTheme from '../../blank/theme';
import { documentsStyles as blankDocumentStyles } from '../../blank/styles/documents';
import { documentsStyles as cyberpunkDocumentStyles } from '../../cyberpunk/styles/documents';
import { documentsStyles as retroDocumentStyles } from '../../retro/styles/documents';
import retroTheme from '../../retro/theme';

const THEME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const blankUi = blankTheme.ui as any;
const retroUi = retroTheme.ui as any;

const editorIconTokens = [
    'editor.document',
    'editor.search',
    'editor.inspector',
    'editor.ai',
    'editor.selection',
    'editor.outline',
    'editor.history',
    'editor.format.bold',
    'editor.format.italic',
    'editor.format.underline',
    'editor.format.bullet-list',
    'editor.insert.code-block',
    'editor.insert.table',
    'editor.insert.image',
] as const satisfies readonly IconToken[];

describe('document editor theme contract', () => {
    it('publishes semantic defaults and blank-theme overrides for editor chrome', () => {
        for (const token of editorIconTokens) {
            expect(DEFAULT_ICONS[token]).toBeTruthy();
            expect(blankIcons[token]).toBeTruthy();
        }
    });

    it('retro document surfaces use shared border tokens', () => {
        const composer = retroDocumentStyles['.document-editor-root .document-ai-composer']?.style;
        const settingCard = retroDocumentStyles['.document-editor-root .setting-card']?.style;
        const revisionItem = retroDocumentStyles['.document-editor-root .revision-item']?.style;

        expect(composer?.border).toContain('var(--md-border-width)');
        expect(composer?.borderRadius).toBe('var(--md-border-radius)');
        expect(settingCard?.border).toContain('var(--md-border-width)');
        expect(settingCard?.borderRadius).toBe('var(--md-border-radius)');
        expect(revisionItem?.border).toContain('var(--md-border-width)');
        expect(revisionItem?.borderRadius).toBe('var(--md-border-radius)');
    });

    it('no theme draws a focus border around the writing canvas', () => {
        const editorCss = readFileSync(
            resolve(THEME_ROOT, '..', 'components', 'documents', 'DocumentEditorRoot.css'),
            'utf8',
        );
        expect(editorCss).not.toMatch(/ProseMirror:focus-visible/);
        for (const styles of [blankDocumentStyles, retroDocumentStyles, cyberpunkDocumentStyles]) {
            expect(Object.keys(styles).some((selector) => selector.includes('ProseMirror:focus'))).toBe(false);
        }
    });

    it('retro keeps home sidebar item offset shadows from being clipped by Or3Scroll', () => {
        const retroCss = readFileSync(resolve(THEME_ROOT, 'retro', 'styles.css'), 'utf8');
        const blankCss = readFileSync(resolve(THEME_ROOT, 'blank', 'styles.css'), 'utf8');

        expect(retroCss).toContain(
            ".sidebar-scroll.or3-scroll .or3-scroll-item {\n\toverflow: visible;"
        );
        expect(retroCss).toContain('display: flow-root;');
        expect(retroCss).toContain('margin-right: 3px;');
        expect(retroCss).toContain(
            '.sidebar-scroll.or3-scroll .or3-scroll-item:hover'
        );
        expect(blankCss).not.toContain(
            '.sidebar-scroll.or3-scroll .or3-scroll-item'
        );
    });

    it('retro keeps chrome pixel fonts but uses a readable stack for the writing canvas', () => {
        const root = retroDocumentStyles['.document-editor-root']?.style;
        const canvas = retroDocumentStyles['.document-editor-root .document-canvas']?.style;
        const content = retroDocumentStyles['.document-editor-root .document-content']?.style;
        const title = retroDocumentStyles['.document-editor-root .document-title-field textarea']?.style;

        expect(root?.fontFamily).toBe('var(--font-sans)');
        expect(canvas?.fontFamily).toContain('IBM Plex Sans');
        expect(content?.fontFamily).toContain('IBM Plex Sans');
        expect(title?.fontFamily).toContain('IBM Plex Sans');
        expect(content?.fontFamily).not.toContain('VT323');
    });

    it.each([
        ['blank', blankUi],
        ['retro', retroUi],
    ])('%s theme keeps pill and link tabs visually distinct', (_name, ui) => {
        const variants = ui.tabs.variants.variant;
        expect(variants.pill.list).toContain('bg-[var(--md-surface-container-low)]');
        expect(variants.link.list).toContain('bg-transparent');
        expect(variants.link.list).not.toContain('surface-container');
    });

    it.each([
        ['blank', blankUi],
        ['retro', retroUi],
    ])('%s theme centers square Nuxt UI buttons', (_name, ui) => {
        expect(ui.button.variants.square.true).toContain('justify-center');
    });
});
