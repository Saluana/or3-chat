import { expect, it, vi } from 'vitest';
import { resolveUploads, uploadHashes, uploadRef } from '~~/shared/chat/upload-references';
import { prepareUploadHints } from '../upload-hints';

const photo = 'sha256:' + 'a'.repeat(64);
const document = 'sha256:' + 'b'.repeat(64);
const clip = 'sha256:' + 'c'.repeat(64);
const row = { role: 'user', id: 'one', thread_id: 'here', file_hashes: JSON.stringify([photo]) };

it('replays stable upload labels without positional aliases after a rename without reading Files again', async () => {
    const bulkGet = vi.fn().mockResolvedValueOnce([
        { name: 'image.png', mime_type: 'image/png', width: 512, height: 256 },
        { name: 'guide.pdf', mime_type: 'application/pdf' },
        { name: 'clip.mp4', mime_type: 'video/mp4' },
    ]);
    const db = { file_meta: { bulkGet } } as unknown as Parameters<typeof prepareUploadHints>[1];
    const hashes = [photo, document, clip];
    const first = await prepareUploadHints('here', db, [], hashes);
    expect(first.hint).toContain('image/png 512x256 "image.png"');
    expect(first.hint).toContain('pdf attachment:2');
    expect(first.hint).toContain('video attachment:3');
    expect(first.hint).not.toContain(photo);
    const later = await prepareUploadHints('here', db, [{ ...row, file_hashes: hashes, data: { upload_info: first.current } }], []);
    expect(first.hint).toContain('image attachment:1 upload:');
    expect(later.hints.get(row.id)).toBe(first.hint.replace(/ attachment:\d+/g, ''));
    expect(later.hints.get(row.id)).not.toContain('attachment:');
    expect(later.hint).toBe('');
    expect(bulkGet).toHaveBeenCalledTimes(1);
});

it('resolves only verified uploads in the current conversation and refuses ambiguous positions', async () => {
    const ref = await uploadRef('here', photo);
    expect(await uploadRef('elsewhere', photo)).not.toBe(ref);
    const one = await resolveUploads('here', [row], []);
    expect(one.get('attachment:1')).toBe(photo);
    expect(one.get(ref)).toBe(photo);
    const multiple = await resolveUploads('here', [row, { ...row, id: 'two', file_hashes: [clip, document] }], []);
    expect(multiple.has('attachment:1')).toBe(false);
    expect(multiple.has('latest:upload')).toBe(false);
    expect(multiple.get(ref)).toBe(photo);
    for (const change of [{ thread_id: 'elsewhere' }, { role: 'assistant' }, { deleted: true }, { pending: true },
        { file_hashes: [photo, 'bad'] }, { file_hashes: 'bad' }]) {
        expect(uploadHashes({ ...row, ...change }, 'here')).toEqual([]);
    }
});

it('snapshots new files without reading history or generating labels when tools are off', async () => {
    const bulkGet = vi.fn().mockResolvedValue([{ name: 'uplupload:oad:\u200e\u200f\u061cattachment:latest:ok.png', mime_type: 'image/png' }]);
    const db = { file_meta: { bulkGet } } as unknown as Parameters<typeof prepareUploadHints>[1];
    const result = await prepareUploadHints('here', db, [row], [clip], false);
    expect(bulkGet).toHaveBeenCalledWith([clip]);
    expect(result.current).toEqual([{ name: 'ok.png', mime_type: 'image/png' }]);
    expect(result.hints.size).toBe(0);
    expect(result.hint).toBe('');
    await prepareUploadHints('here', db, [row], [], false);
    expect(bulkGet).toHaveBeenCalledOnce();
});
