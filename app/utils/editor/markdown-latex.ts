type MathToken = { content: string; markup: string };
type MathInlineState = {
    src: string;
    pos: number;
    posMax: number;
    push(type: string, tag: string, nesting: 0): MathToken;
};
export type MathMarkdownParser = {
    inline: { ruler: { before(before: string, name: string, rule: (state: MathInlineState, silent: boolean) => boolean): void } };
    renderer: { rules: Record<string, (tokens: MathToken[], index: number) => string> };
    utils: { escapeHtml(text: string): string };
};

const LATEX_SPANS = [
    { open: '\\[', close: '\\]', kind: 'display' },
    { open: '\\(', close: '\\)', kind: 'inline' },
] as const;

/**
 * Inline `\[…\]` and `\(…\)` math. It runs inside markdown-it's inline scanner
 * before the escape rule: code spans are consumed as whole tokens before this
 * rule can see their contents, and fenced or indented code never reaches inline
 * parsing, so literal code keeps its backslashes. A candidate containing a
 * backtick is left alone, since a code span may begin inside it.
 */
export function registerLatexSpans(
    parser: MathMarkdownParser,
    name: string,
    markup: { display: string; inline: string },
) {
    parser.inline.ruler.before('escape', name, (state, silent) => {
        for (const span of LATEX_SPANS) {
            if (!state.src.startsWith(span.open, state.pos)) continue;
            const start = state.pos + span.open.length;
            const close = state.src.indexOf(span.close, start);
            if (close < 0 || close + span.close.length > state.posMax) continue;
            const content = state.src.slice(start, close);
            if (!content.trim() || content.includes('`')) continue;
            if (!silent) {
                const token = state.push(name, '', 0);
                token.content = content;
                token.markup = markup[span.kind];
            }
            state.pos = close + span.close.length;
            return true;
        }
        return false;
    });
}
