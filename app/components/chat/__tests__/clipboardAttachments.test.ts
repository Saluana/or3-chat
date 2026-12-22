import { expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { useChatInputAttachments } from '../chat-input/useChatInputAttachments';
it.each([true, false])(
    'only attaches a clipboard image without plain text (text=%s)',
    async (withText) => {
        const added: unknown[] = [];
        const scope = effectScope();
        const api = scope.run(() =>
            useChatInputAttachments({
                maxFiles: 10,
                onImageAdd: (a) => added.push(a),
                onImageRemove: () => {},
            })
        )!;
        const png = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', {
            type: 'image/png',
        });
        const getData = vi.fn((t: string) =>
            t === 'text/html'
                ? '<img src="example.png">'
                : withText
                  ? 'Region\tQ1\nNorth\t10'
                  : ''
        );
        const event = {
            preventDefault: vi.fn(),
            clipboardData: {
                getData,
                items: [
                    {
                        type: 'text/plain',
                        kind: 'string',
                        getAsFile: () => null,
                    },
                    {
                        type: 'text/html',
                        kind: 'string',
                        getAsFile: () => null,
                    },
                    { type: 'image/png', kind: 'file', getAsFile: () => png },
                ],
            },
        };
        await api.handlePaste(event as unknown as ClipboardEvent);
        expect(added).toHaveLength(withText ? 0 : 1);
        expect(event.preventDefault).toHaveBeenCalledTimes(withText ? 0 : 1);
        scope.stop();
    }
);

// macOS puts a copied file's name on the clipboard beside the file itself.
it.each([
    ['one file', ['Screen Shot.png']],
    ['several files', ['one.png', 'two.png']],
])('attaches %s copied from the file manager', async (_label, names) => {
    const added: Array<{ name: string }> = [];
    const scope = effectScope();
    const api = scope.run(() =>
        useChatInputAttachments({
            maxFiles: 10,
            onImageAdd: (a) => added.push(a),
            onImageRemove: () => {},
        })
    )!;
    const event = {
        preventDefault: vi.fn(),
        clipboardData: {
            getData: (type: string) =>
                type === 'text/plain' ? names.join('\r') : '',
            items: [
                { type: 'text/plain', kind: 'string', getAsFile: () => null },
                ...names.map((name) => ({
                    type: 'image/png',
                    kind: 'file',
                    getAsFile: () =>
                        new File([new Uint8Array([137, 80, 78, 71])], name, {
                            type: 'image/png',
                        }),
                })),
            ],
        },
    };
    await api.handlePaste(event as unknown as ClipboardEvent);
    expect(added.map((item) => item.name)).toEqual(names);
    expect(event.preventDefault).toHaveBeenCalled();
    scope.stop();
});

it('reserves pending text imports immediately and inserts references in selection order', async () => {
    const scope = effectScope();
    const started: string[] = [];
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const api = scope.run(() => useChatInputAttachments({
        maxFiles: 10,
        onImageAdd: () => {},
        onImageRemove: () => {},
        onTextFile: async file => {
            started.push(file.name);
            if (file.name === 'one.txt') await first;
        },
    }))!;
    try {
        const names = ['one.txt', 'two.md', 'three.csv'];
        const batch = api.processFiles(names.map(name => new File(['hello'], name)));
        expect(api.pendingTextImports.value).toBe(3);
        await Promise.resolve();
        expect(started).toEqual(['one.txt']);
        release();
        await batch;
        expect(started).toEqual(names);
        expect(api.pendingTextImports.value).toBe(0);
    } finally {
        release();
        scope.stop();
    }
});
