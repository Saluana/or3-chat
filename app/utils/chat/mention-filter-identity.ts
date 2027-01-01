import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import type { MentionItem } from './mention-references';
import type { OpenRouterMessage, InferHookCallback } from '~/core/hooks/hook-types';

type MentionFilter = InferHookCallback<'ai.chat.messages:filter:before_send'>;
type PrepareFiles = (doc: object, files: MentionItem[]) => Promise<OpenRouterMessage[] | null>;
let current: { filter: MentionFilter; prepareFiles?: PrepareFiles } | undefined;

/** Track only the built-in mention filter; ownership ends with its hook registration. */
export function registerBuiltinMentionFilter(hooks: Pick<TypedHookEngine, 'on'>, filter: MentionFilter, prepareFiles?: PrepareFiles): () => void {
    const dispose = hooks.on('ai.chat.messages:filter:before_send', filter);
    const registration = { filter, prepareFiles };
    current = registration;
    let active = true;
    return () => {
        if (!active) return;
        active = false;
        dispose();
        if (current === registration) current = undefined;
    };
}

export function getBuiltinMentionFilter(): MentionFilter | undefined { return current?.filter; }
export function getFileMentionPreparer(): PrepareFiles | undefined { return current?.prepareFiles; }
