import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { MediaModel } from '../catalog';
import { parseMediaDeclaration } from '../contribution';
import { compatibleVideoDefault, prepareMediaArgs } from '../tools';
import { videos } from './fixtures';

const omni: MediaModel = { id: 'google/gemini-omni-1.2-flash', name: 'Omni', created: 0,
    inputs: ['video', 'text', 'image'], required: [], frames: [], inlineVideo: true,
    parameters: { task: { type: 'string', values: ['generate', 'extend'] }, duration: { type: 'integer', values: [4, 5, 8] } } };
const preferred = { ...omni, id: 'meta/muse-video-2', inlineVideo: false };
const args = { action: 'extend', source: 'latest:video', prompt: 'Continue walking' };

it('prepares the private extension before submission, respecting the user and policy', () => {
    const rows = [preferred, omni];
    expect(compatibleVideoDefault(rows, preferred, omni.id, args)).toBe(omni);
    expect(compatibleVideoDefault(rows, { ...preferred, inlineVideo: true, parameters: {} }, omni.id, args)).toBe(omni);
    expect(compatibleVideoDefault(rows, preferred, omni.id, { ...args, model: preferred.id })).toBe(preferred);
    expect(compatibleVideoDefault([preferred], preferred, omni.id, args)).toBe(preferred);
    expect(compatibleVideoDefault(rows, preferred, omni.id, { ...args, action: 'edit' })).toBe(preferred);
    const input = prepareMediaArgs('video', omni, { ...args, aspectRatio: '9:16', resolution: '720p', seed: 123, quality: 'high' });
    const body = videos.build(input, () => 'clip');
    expect(body).toEqual({ task: 'extend', model: omni.id, prompt: args.prompt, duration: 5,
        input_references: [{ type: 'video_url', video_url: { url: 'clip' } }] });
    expect(() => prepareMediaArgs('video', omni, { ...args, duration: 7 })).toThrow();
    expect(() => videos.build({ ...args, previous_job_id: 'forged' }, () => '')).toThrow();
});

it('authorizes the private original but only sends the new scene and character references', () => {
    const resolve = vi.fn((id: string) => id);
    const input = { action: 'generate', prompt: 'At the alley', appendTo: 'latest:video', references: ['latest:image'] };
    const body = videos.build(input, resolve);
    expect(resolve.mock.calls).toEqual([['latest:video', 'video'], ['latest:image', 'image']]);
    expect(JSON.stringify(body)).not.toContain('latest:video');
    expect(body.input_references).toEqual([{ type: 'image_url', image_url: { url: 'latest:image' } }]);
    for (const conflict of [{ action: 'extend' }, { videoReference: 'latest:video' }, { source: 'latest:image' }])
        expect(() => videos.build({ ...input, ...conflict }, resolve)).toThrow();
});

it.skipIf(!process.env.OR3_VIDEO_PLUGIN)('accepts the external video package without a host-specific tool name', () => {
    const read = (file: string) => JSON.parse(readFileSync(process.env.OR3_VIDEO_PLUGIN + '/' + file + '.json', 'utf8'));
    const tool = read('tool');
    expect(parseMediaDeclaration(read('provider-tool'), tool).tool).toEqual(tool);
});
