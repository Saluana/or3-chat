import type { ShikiGrammarId } from './shiki-grammars';

export const shikiLanguages: ReadonlyArray<{ id: ShikiGrammarId; aliases?: string[] }> = [
    { id: 'typescript', aliases: ['ts'] },
    { id: 'tsx' },
    { id: 'javascript', aliases: ['js'] },
    { id: 'jsx' },
    { id: 'json' },
    { id: 'bash' },
    { id: 'shell', aliases: ['shellscript', 'shellsession', 'sh', 'zsh'] },
    { id: 'python', aliases: ['py'] },
    { id: 'diff' },
    { id: 'markdown', aliases: ['md'] },
    { id: 'vue' },
    { id: 'html' },
    { id: 'css' },
    { id: 'go' },
    { id: 'rust' },
    { id: 'yaml', aliases: ['yml'] },
];
