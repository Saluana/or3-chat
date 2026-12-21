// Grammar imports live on the page only. A worker is bundled separately and
// would otherwise ship a second copy of every grammar.
export const shikiGrammarLoaders = {
    typescript: () => import('@shikijs/langs/typescript'),
    tsx: () => import('@shikijs/langs/tsx'),
    javascript: () => import('@shikijs/langs/javascript'),
    jsx: () => import('@shikijs/langs/jsx'),
    json: () => import('@shikijs/langs/json'),
    bash: () => import('@shikijs/langs/bash'),
    shell: () => import('@shikijs/langs/shellscript'),
    python: () => import('@shikijs/langs/python'),
    diff: () => import('@shikijs/langs/diff'),
    markdown: () => import('@shikijs/langs/markdown'),
    vue: () => import('@shikijs/langs/vue'),
    html: () => import('@shikijs/langs/html'),
    css: () => import('@shikijs/langs/css'),
    go: () => import('@shikijs/langs/go'),
    rust: () => import('@shikijs/langs/rust'),
    yaml: () => import('@shikijs/langs/yaml'),
};
export type ShikiDefinition = Awaited<ReturnType<typeof shikiGrammarLoaders.typescript>>['default'];
export type ShikiGrammarId = keyof typeof shikiGrammarLoaders;
