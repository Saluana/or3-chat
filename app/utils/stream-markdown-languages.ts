import { shikiGrammarLoaders } from './markdown/shiki-grammars';
import { shikiLanguages } from './markdown/shiki-languages';
import { registerDefaultShikiLanguages, registerShikiLanguages } from 'streamdown-vue/shiki';

// Keep the renderer's language registry and fallback behavior, but initialize
// local grammars only when a fence uses them. The default entry otherwise
// loads every local grammar together on the first code block (or docs warmup).
// This module stays behind the existing lazy message/documentation boundaries.
registerDefaultShikiLanguages();
registerShikiLanguages(shikiLanguages.map(({ id, aliases }) => ({
    id, aliases, lazy: true, loader: shikiGrammarLoaders[id],
})));
