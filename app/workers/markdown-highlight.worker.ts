/// <reference lib="webworker" />
import {
    createStreamingHighlighter, loadRegisteredShikiLanguage, registerDefaultShikiLanguages, registerShikiLanguages, useShikiHighlighter,
} from 'streamdown-vue/shiki';
import type { ShikiDefinition } from '../utils/markdown/shiki-grammars';
import { shikiLanguages } from '../utils/markdown/shiki-languages';
import type { HighlightWorkerMessage, HighlightResponse } from '../utils/markdown/highlight-worker-pool';

const context = self as unknown as DedicatedWorkerGlobalScope;
const blocks = new Map<number, { highlight?: ReturnType<typeof createStreamingHighlighter> }>();
// The page owns the grammar chunks. Ask for one the first time a fence needs it.
type GrammarModule = { default: ShikiDefinition };
const grammars = new Map<string, { resolve: (grammar: GrammarModule) => void; reject: (error: Error) => void }>();
// Preserve Streamdown’s remote-only languages before overriding the local loaders.
registerDefaultShikiLanguages();
registerShikiLanguages(shikiLanguages.map(({ id, aliases }) => ({
    id, aliases, lazy: true,
    loader: () => new Promise<GrammarModule>((resolve, reject) => {
        grammars.set(id, { resolve, reject });
        context.postMessage({ grammar: id } satisfies HighlightResponse);
    }),
})));
context.onmessage = async (event: MessageEvent<HighlightWorkerMessage>) => {
    if ('grammar' in event.data) {
        const pending = grammars.get(event.data.grammar);
        grammars.delete(event.data.grammar);
        if (event.data.definition) pending?.resolve({ default: event.data.definition });
        else pending?.reject(new Error('Grammar unavailable'));
        return;
    }
    if ('release' in event.data) {
        blocks.delete(event.data.release);
        return;
    }
    const { id, blockId, code, language, theme } = event.data;
    const block = blocks.get(blockId) ?? {};
    if (blockId !== 0) blocks.set(blockId, block);
    try {
        const highlighter = await useShikiHighlighter();
        if (!highlighter.getLoadedLanguages().includes(language)) {
            await loadRegisteredShikiLanguage(language);
        }
        // A release can arrive while a lazy grammar is loading. Complete the
        // protocol reply without restoring state owned by an unmounted block.
        if (blockId !== 0 && blocks.get(blockId) !== block) {
            context.postMessage({ id, failed: true } satisfies HighlightResponse);
            return;
        }
        block.highlight ??= createStreamingHighlighter(highlighter);
        const html = block.highlight({ code, language, theme });
        context.postMessage({ id, html } satisfies HighlightResponse);
    } catch {
        // Never echo message contents or provider data in worker errors.
        context.postMessage({ id, failed: true } satisfies HighlightResponse);
    }
};
