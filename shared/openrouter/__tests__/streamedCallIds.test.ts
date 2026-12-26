import { expect, it } from 'vitest';
import { parseOpenRouterSSE } from '../parseOpenRouterSSE';
const stream = (chunks: unknown[]) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            const e = new TextEncoder();
            for (const x of chunks)
                c.enqueue(e.encode('data: ' + JSON.stringify(x) + '\n\n'));
            c.enqueue(e.encode('data: [DONE]\n\n'));
            c.close();
        },
    });
const d = (tool_calls: unknown[], finish_reason: string | null = null) => ({
    choices: [{ delta: { tool_calls }, finish_reason }],
});
const cases: Record<string, unknown[]> = {
    control: [
        d([
            {
                index: 0,
                id: 'call-1',
                function: { name: 'a', arguments: '{"x"' },
            },
        ]),
        d([{ index: 0, function: { arguments: ':1}' } }], 'tool_calls'),
    ],
    'empty id continuation': [
        d([
            {
                index: 0,
                id: 'call-1',
                function: { name: 'a', arguments: '{"x"' },
            },
        ]),
        d([{ index: 0, id: '', function: { arguments: ':1}' } }], 'tool_calls'),
    ],
    'null id continuation': [
        d([
            {
                index: 0,
                id: 'call-1',
                function: { name: 'a', arguments: '{"x"' },
            },
        ]),
        d(
            [
                {
                    index: 0,
                    id: null,
                    function: { name: null, arguments: ':1}' },
                },
            ],
            'tool_calls'
        ),
    ],
    'two calls, no index': [
        d(
            [
                { id: 'call-1', function: { name: 'a', arguments: '{"x":1}' } },
                { id: 'call-2', function: { name: 'b', arguments: '{"y":2}' } },
            ],
            'tool_calls'
        ),
    ],
};
it.each(Object.keys(cases))(
    'preserves streamed call IDs for %s',
    async (name) => {
        const out: unknown[] = [];
        for await (const e of parseOpenRouterSSE(stream(cases[name]!)))
            if (e.type === 'tool_call') out.push(e);
        expect(out).toMatchObject(
            name.startsWith('two')
                ? [
                      { tool_call: { id: 'call-1' } },
                      { tool_call: { id: 'call-2' } },
                  ]
                : [
                      {
                          tool_call: {
                              id: 'call-1',
                              function: { arguments: '{"x":1}' },
                          },
                      },
                  ]
        );
    }
);

it('still rejects a new nonempty ID at the same explicit index', async () => {
    const events = parseOpenRouterSSE(
        stream([
            d([{ index: 0, id: 'first', function: { name: 'a' } }]),
            d(
                [{ index: 0, id: 'second', function: { name: 'b' } }],
                'tool_calls'
            ),
        ])
    );
    await expect(events.next()).rejects.toThrow(
        'conflicting streamed tool call ID'
    );
});

it.each([undefined, 1])('continues the latest call when a chunk omits the ID and index (prior index %s)', async index => {
    const calls: unknown[] = [];
    for await (const event of parseOpenRouterSSE(
        stream([
            d([{ id: 'call-1', function: { name: 'a', arguments: '{"x"' } }]),
            d([{ function: { arguments: ':1}' } }]),
            d([{ index, id: 'call-2', function: { name: 'b', arguments: '{"y"' } }]),
            d([{ id: '', function: { arguments: ':2}' } }], 'tool_calls'),
        ])
    ))
        if (event.type === 'tool_call') calls.push(event.tool_call);
    expect(calls).toMatchObject([
        { id: 'call-1', function: { arguments: '{"x":1}' } },
        { id: 'call-2', function: { arguments: '{"y":2}' } },
    ]);
});
