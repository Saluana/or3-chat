import { describe, expect, it } from 'vitest';
import {
    createContinuationDeltaNormalizer,
    normalizeStreamingMessage,
} from '../messages';

describe('stream message normalization', () => {
    it('canonicalizes content, reasoning, duplicate tools, and malformed tool chunks', () => {
        const normalized = normalizeStreamingMessage({
            content: 'legacy text',
            reasoning_text: 'legacy reasoning',
            data: {
                content: 'stored text',
                reasoning_text: 'stored reasoning',
                tool_calls: [
                    null,
                    'bad',
                    { id: '', name: 'missing-id' },
                    {
                        id: 'call-1',
                        type: 'function',
                        function: {
                            name: 'lookup',
                            arguments: '{"q":"old"}',
                        },
                    },
                    {
                        id: 'call-1',
                        name: 'lookup',
                        args: '{"q":"new"}',
                        status: 'complete',
                        result: 'answer',
                    },
                ],
            },
        });

        expect(normalized).toEqual({
            text: 'stored text',
            reasoningText: 'stored reasoning',
            toolCalls: [
                {
                    id: 'call-1',
                    name: 'lookup',
                    args: '{"q":"new"}',
                    status: 'complete',
                    result: 'answer',
                    error: undefined,
                    fingerprint: undefined,
                },
            ],
        });
    });

    it('removes a fragmented continuation marker and replayed suffix once', () => {
        const normalizer = createContinuationDeltaNormalizer(
            'The quick brown fox'
        );
        const chunks = [
            normalizer.push('>'),
            normalizer.push('>brown fox'),
            normalizer.push(' jumps'),
            normalizer.finish(),
        ];

        expect(`The quick brown fox${chunks.join('')}`).toBe(
            'The quick brown fox jumps'
        );
    });

    it('waits for a longer replay even when a shorter suffix matches', () => {
        const stream = createContinuationDeltaNormalizer('abcabc');

        expect(stream.push('>>abc')).toBe('');
        expect(stream.push('abc!')).toBe('!');
        expect(stream.finish()).toBe('');
    });

    it.each([
        ['Total: 100', '00 items.'],
        ['Number 123', '123'],
        ['bana', 'na bread'],
        ['ha', 'ha!'],
        ['The first word is echo', ' echo.'],
        ['Go go', ' go again'],
        ['The bar', 'barian'],
        ['const grid = [[', '[[1]]]];'],
    ])('keeps literal repetitions after %j at every chunk boundary', (base, delta) => {
        const marked = '>>' + delta;
        for (let cut = 0; cut <= marked.length; cut++) {
            const stream = createContinuationDeltaNormalizer(base);
            const output = stream.push(marked.slice(0, cut))
                + stream.push(marked.slice(cut)) + stream.finish();
            expect(output).toBe(delta);
        }
    });

    it('keeps a partial-word suffix on disconnect while checking for a longer replay', () => {
        const stream = createContinuationDeltaNormalizer('banana');
        expect(stream.push('>>na')).toBe('');
        expect(stream.finish('interrupted')).toBe('na');
        expect(stream.finish()).toBe('');
    });

    it.each([
        ['She opened the door and he', ['>', '> opened', ' the door'], ' opened the door'],
        ['Hello', ['!'], '!'],
        ['She opened the door and he', ['>>and he'], ''],
        ['She opened the door and he', ['>'], ''],
        ['Start abcdefghijklmnopqrstuvwxyz end', ['>>abcdefghijklmnopqrstuvwx'], 'abcdefghijklmnopqrstuvwx'],
        ['Start abcdefghijklmnopqrstuvwxyz end', ['>>abcdefghijklmnopqrstuvwxy'], ''],
    ])('settles held text on Stop after %j with %j', (base, parts, expected) => {
        const stream = createContinuationDeltaNormalizer(base);
        expect(parts.map((part) => stream.push(part)).join('')).toBe('');
        expect(stream.finish('stopped')).toBe(expected);
        expect(stream.finish('stopped')).toBe('');
        expect(stream.finish()).toBe('');
    });

    it('limits only stopped text, not a completed or interrupted continuation', () => {
        const held = 'abcdefghijklmnopqrstuvwxy';
        for (const reason of [undefined, 'interrupted'] as const) {
            const stream = createContinuationDeltaNormalizer('Start abcdefghijklmnopqrstuvwxyz end');
            expect(stream.push('>>' + held)).toBe('');
            expect(stream.finish(reason)).toBe(held);
        }
    });

    it('emits a single final character immediately when replay cannot grow', () => {
        const stream = createContinuationDeltaNormalizer('abc');

        expect(stream.push('>>c')).toBe('c');
        expect(stream.finish()).toBe('');
    });

    it('flushes an incomplete replay on disconnect', () => {
        const stream = createContinuationDeltaNormalizer('abc');

        expect(stream.push('>>ab')).toBe('');
        expect(stream.finish()).toBe('ab');
        expect(stream.finish()).toBe('');
    });

    it('ignores malformed deltas and flushes a short prefix-less final chunk', () => {
        const normalizer = createContinuationDeltaNormalizer('Done.');

        expect(normalizer.push(null)).toBe('');
        expect(normalizer.push({ text: 'bad' })).toBe('');
        expect(normalizer.push('!')).toBe('');
        expect(normalizer.finish()).toBe('!');
    });

    it.each([
        ['The blue washer blinked.\n\nM', 'ara stood', 'ara stood'],
        ['The blue washer blinked.', 'Mara stood', ' Mara stood'],
        ['A', 'blue washer', ' blue washer'],
        ['I', 'stood', ' stood'],
        ['M', ' stood', ' stood'],
    ])('joins a split stream after %s', (previous, next, expected) => {
        const stream = createContinuationDeltaNormalizer(previous);
        const result = stream.push(next.slice(0, 1))
            + stream.push(next.slice(1)) + stream.finish();
        expect(result).toBe(expected);
    });

    it.each([
        ['revolu', 'tion', 'revolution'],
        ['12', '345', '12345'],
        ['Hello', ' world', 'Hello world'],
        ['Hello', 'world', 'Helloworld'],
        ['The dog', 'dog walked.', 'The dog walked.'],
    ])('honors the explicit marker after %s with %j', (base, delta, expected) => {
        const stream = createContinuationDeltaNormalizer(base);
        const result = stream.push('>') + stream.push('>' + delta[0])
            + stream.push(delta.slice(1)) + stream.finish();
        expect(base + result).toBe(expected);
    });

    it('adds continuation boundary spacing exactly once across chunks', () => {
        const normalizer = createContinuationDeltaNormalizer('Hello');

        expect(normalizer.push('world')).toBe(' world');
        expect(normalizer.push(' again')).toBe(' again');
        expect(normalizer.finish()).toBe('');
    });
});
