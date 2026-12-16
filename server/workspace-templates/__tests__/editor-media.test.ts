import { beforeEach, expect, it, vi } from 'vitest';
import type { TemplatePage } from '../../../shared/workspace-templates/schema';
import type { PublicationRecord } from '../store';

const read = vi.hoisted(() => vi.fn());
vi.mock('../../storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: () => ({ templateMedia: { read } }),
}));
vi.mock('../access', () => ({ requireTemplateHost: vi.fn() }));
vi.mock('../store', () => ({
    published: vi.fn(),
    unavailable: () => { throw new Error('unavailable'); },
}));
import { editorMedia } from '../public-media';

beforeEach(() => { read.mockReset(); });
const page = {
    cover: 'a', icon: 'i-photo',
    sections: [{ id: 'gallery', type: 'gallery', items: [...'abcdeda'].map(image => ({ image })) }],
} as unknown as TemplatePage;
const publication = {
    media: Object.fromEntries([...'abcdef'].map(id => [id, { id, mime: 'image/webp', sizeBytes: 1 }])),
} as unknown as PublicationRecord;

it('hydrates just the referenced digests once with at most three active reads', async () => {
    let active = 0;
    let peak = 0;
    read.mockImplementation(async (id: string) => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return Buffer.from(id);
    });
    const result = await editorMedia(page, publication);
    expect(read).toHaveBeenCalledTimes(5);
    expect(read).not.toHaveBeenCalledWith('f');
    expect(peak).toBe(3);
    expect(result.cover).toBe('data:image/webp;base64,YQ==');
    expect(result.icon).toBe('i-photo');
    expect(result.sections[0]).toMatchObject({
        items: [...'abcdeda'].map(id => ({ image: 'data:image/webp;base64,' + Buffer.from(id).toString('base64') })),
    });
});

it('rejects missing media without looking up arbitrary storage IDs', async () => {
    read.mockResolvedValue(Buffer.from('a'));
    await expect(editorMedia({ ...page, cover: 'constructor' }, publication)).rejects.toThrow('unavailable');
    expect(read).not.toHaveBeenCalledWith('constructor');
});
