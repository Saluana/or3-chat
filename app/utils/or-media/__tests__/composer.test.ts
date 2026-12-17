import { expect, it } from 'vitest';
import { images } from '~~/shared/or-media/images';
import { videos } from '~~/shared/or-media/videos';
import { mediaAttachmentPlan, retryMediaFiles } from '../composer';

const image = { type: 'image/jpeg', url: 'photo' };
const video = { type: 'video/mp4', url: 'clip' };
const textOnly = { image: false, video: false };
const imageTool = { type: 'function' as const, function: images.tool };
const videoTool = { type: 'function' as const, function: videos.tool };

it('uses saved positions including prior and non-media files without copying hashes into the prompt', () => {
    const files = [image, { type: 'application/pdf', url: 'pdf' }, video, image];
    const hashes = ['prior', 'photo', 'pdf', 'clip'];
    const result = mediaAttachmentPlan(files, hashes, [videoTool], textOnly);
    expect(result.hint).toBe('[Media tool references for this message: image attachment:2, video attachment:4]');
});

it('preserves normal input for a vision model and blocks unsupported media without a matching tool', () => {
    expect(mediaAttachmentPlan([image], ['photo'], [], { ...textOnly, image: true }).blocked).toBeUndefined();
    expect(mediaAttachmentPlan([image], ['photo'], [], textOnly).blocked).toBe('image');
    expect(mediaAttachmentPlan([video], ['clip'], [imageTool], textOnly).blocked).toBe('video');
    expect(mediaAttachmentPlan([image], ['photo'], [imageTool], textOnly).hint).toContain('image attachment:1');
});

it('does not authorize an unstored attachment or formats the generation provider cannot read', () => {
    expect(mediaAttachmentPlan([image], [], [imageTool], textOnly).blocked).toBe('image');
    expect(mediaAttachmentPlan([{ ...video, type: 'video/webm' }], ['clip'], [videoTool], textOnly).blocked).toBe('video');
});

it('rechecks original attachments when a retry loses its media tool or a saved file', () => {
    const hashes = ['pdf', 'clip'];
    const pdf = { mime_type: 'application/pdf', deleted: false };
    const clip = { mime_type: 'video/mp4', deleted: false };
    const files = retryMediaFiles(hashes, [pdf, clip])!;
    expect(mediaAttachmentPlan(files, hashes, [], textOnly).blocked).toBe('video');
    expect(mediaAttachmentPlan(files, hashes, [videoTool], textOnly).hint).toContain('video attachment:2');
    expect(retryMediaFiles(hashes, [undefined, clip])).toBeNull();
    expect(retryMediaFiles(hashes, [pdf, { ...clip, deleted: true }])).toBeNull();
});
