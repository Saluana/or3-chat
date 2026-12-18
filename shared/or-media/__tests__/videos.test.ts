import { describe, expect, it, vi } from 'vitest';
import { validateToolDefinition } from '../../chat/tool-schema';
import { videos } from './fixtures';

describe('Clip studio', () => {
    const prompt = 'Slowly approach the cabin';
    const file = 'workspace-file-sha256-' + 'f'.repeat(64);
    const image = 'data:image/png;base64,aW1hZ2U=';
    const video = 'data:video/mp4;base64,dmlkZW8=';

    it('offers a valid tool and bounds the cost of a text-only request', () => {
        expect(validateToolDefinition({ type: 'function', function: videos.tool }).valid).toBe(true);
        const resolve = vi.fn();
        expect(videos.build({ prompt: '  ' + prompt + '  ' }, resolve)).toEqual({
            model: 'google/gemini-omni-1.2-flash',
            prompt,
            task: 'generate',
            duration: 5,
            resolution: '720p',
        });
        expect(resolve).not.toHaveBeenCalled();
    });

    it('distinguishes a motion reference from a source clip and accepts image guidance alongside it', () => {
        const resolve = vi.fn((id: string) => id === 'attachment:1' ? video : image);
        const body = videos.build({
            prompt, references: [file], videoReference: 'attachment:1', duration: 3, aspectRatio: '9:16', resolution: '360p',
        }, resolve);
        expect(resolve.mock.calls).toEqual([[file, 'image'], ['attachment:1', 'video']]);
        expect(body).toMatchObject({
            task: 'generate', duration: 3, aspect_ratio: '9:16', resolution: '360p',
            input_references: [
                { type: 'image_url', image_url: { url: image } },
                { type: 'video_url', video_url: { url: video } },
            ],
        });
        expect(body).not.toHaveProperty('frame_images');
    });

    it('keeps four ordered guide images separate from first and last frames', () => {
        const references = [file, 'attachment:1', 'attachment:2', 'attachment:3'];
        const body = videos.build({ prompt, references }, id => id);
        expect(body.input_references).toEqual(references.map(url => ({ type: 'image_url', image_url: { url } })));
        expect(body.frame_images).toBeUndefined();
    });

    it('maps a generated image and an uploaded image to the requested frame positions', () => {
        const resolve = vi.fn(() => image);
        const body = videos.build({ prompt, firstFrame: 'latest:image', lastFrame: 'attachment:2' }, resolve);
        expect(resolve.mock.calls).toEqual([['latest:image', 'image'], ['attachment:2', 'image']]);
        expect(body.frame_images).toEqual(['first_frame', 'last_frame'].map(frame_type => ({
            type: 'image_url', image_url: { url: image }, frame_type,
        })));
        expect(body).not.toHaveProperty('input_references');
    });

    it.each(['edit', 'extend'])('resolves the current clip for %s without exposing job IDs', action => {
        const resolve = vi.fn(() => video);
        const body = videos.build({ prompt, action, source: 'latest:video' }, resolve);
        expect(resolve.mock.calls).toEqual([['latest:video', 'video']]);
        expect(body).toMatchObject({
            task: action, duration: 5,
            input_references: [{ type: 'video_url', video_url: { url: video } }],
        });
        expect(body).not.toHaveProperty('previous_job_id');
    });

    it('stops when the host denies access to a file', () => {
        expect(() => videos.build({ prompt, action: 'edit', source: file }, () => {
            throw new Error('Access denied');
        })).toThrow('Access denied');
    });

    it.each([
        { prompt: '  ' }, { prompt: 'a'.repeat(4001) }, { duration: 0 }, { duration: 21 }, { duration: 4.5 },
        { resolution: 'huge' }, { aspectRatio: 'invalid' }, { action: 'edit' }, { action: 'extend' },
        { source: 'latest:video' }, { action: 'edit', source: 'latest:image' },
        { action: 'extend', source: file, references: ['latest:image'] },
        { firstFrame: file, videoReference: 'attachment:1' }, { lastFrame: file },
        { firstFrame: 'latest:image', references: [file] }, { references: [file, file] },
        { references: [file, 'attachment:1', 'attachment:2', 'attachment:3', 'attachment:4'] },
        { videoReference: 'https://example.org/clip.mp4' }, { firstFrame: image },
        { model: 'custom' }, { callback_url: 'https://example.org' }, { previous_job_id: 'another-user' },
    ])('rejects invalid requests before reading files %#', args => {
        const resolve = vi.fn();
        expect(() => videos.build({ prompt, ...args }, resolve)).toThrow();
        expect(resolve).not.toHaveBeenCalled();
    });
});
