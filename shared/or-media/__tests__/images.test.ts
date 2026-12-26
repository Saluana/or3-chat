import { describe, expect, it, vi } from 'vitest';
import { validateToolDefinition } from '../../chat/tool-schema';
import { images } from './fixtures';

describe('Picture studio', () => {
    const prompt = 'A winter cabin';
    const file = 'workspace-file-sha256-' + 'a'.repeat(64);

    it('registers a valid tool and requests one inline image without leaking tool arguments', () => {
        expect(validateToolDefinition({ type: 'function', function: images.tool }).valid).toBe(true);
        const resolve = vi.fn();
        expect(images.build({ prompt: `  ${prompt}  `, action: 'generate' }, resolve)).toEqual({
            model: 'bytedance-seed/seedream-4.5',
            prompt,
            n: 1,
            response_format: 'b64_json',
        });
        expect(resolve).not.toHaveBeenCalled();
    });

    it('resolves the edit source first and preserves reference order', () => {
        const references = ['latest:image', 'attachment:2', file];
        const resolve = vi.fn((id: string) => 'data:image/png;base64,' + btoa(id));
        const body = images.build({
            action: 'edit', prompt, references, aspectRatio: '16:9', resolution: '2K',
        }, resolve);
        expect(resolve.mock.calls).toEqual(references.map(id => [id, 'image']));
        expect(body).toMatchObject({
            aspect_ratio: '16:9',
            resolution: '2K',
            input_references: references.map(id => ({
                type: 'image_url', image_url: { url: 'data:image/png;base64,' + btoa(id) },
            })),
        });
        expect(body).not.toHaveProperty('action');
        expect(body).not.toHaveProperty('references');
    });

    it('keeps mockup numbering local even on single-output models', () => {
        expect(images.build({ prompt, imageIndex: 5 }, vi.fn())).toEqual(images.build({ prompt }, vi.fn()));
    });

    it('does not substitute a text-only request if reference resolution fails', () => {
        expect(() => images.build({ prompt, references: [file] }, () => {
            throw new Error('No access');
        })).toThrow('No access');
    });

    it.each([
        { prompt: '   ' }, { prompt: 'a'.repeat(4001) },
        { prompt, action: 'edit' }, { prompt, action: 'edit', references: [] },
        { prompt, references: ['latest:video'] }, { prompt, references: ['attachment:0'] },
        { prompt, references: ['https://example.org/image.png'] },
        { prompt, references: ['data:image/png;base64,AAAA'] },
        { prompt, references: [file, file] },
        { prompt, references: [1, 2, 3, 4, 5].map(n => 'attachment:' + n) },
        { prompt, aspectRatio: 'unsupported' }, { prompt, resolution: 'huge' },
        { prompt, n: 8 }, { prompt, model: 'https://untrusted/model' },
        { prompt, imageIndex: 0 }, { prompt, imageIndex: 7 }, { prompt, imageIndex: 1.5 },
        { prompt, provider: {} }, { prompt, input_references: [] },
    ])('refuses invalid or unauthorized parameters before reading any files (case %#)', args => {
        const resolve = vi.fn();
        expect(() => images.build(args, resolve)).toThrow();
        expect(resolve).not.toHaveBeenCalled();
    });
});
