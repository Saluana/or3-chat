import { expect, it } from 'vitest';
import { promptJsonToString } from '../prompt-utils';

const text = (value: string) => ({ type: 'text', text: value });

it('keeps a line break between the words around it', () => {
    expect(promptJsonToString({ type: 'doc', content: [
        { type: 'paragraph', content: [text('Be brief.'), { type: 'hardBreak' }, text('Cite sources.')] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('One')] }] }] },
    ] })).toBe('Be brief.\nCite sources.\nOne');
});
