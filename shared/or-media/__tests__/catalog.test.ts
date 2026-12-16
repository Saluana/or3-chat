import { expect, it, vi } from 'vitest';
import { cachedCatalog, checkCapabilities, checkReferenceSize, modelRules, normalizeCatalog, searchModels, selectModel } from '../catalog';
import { videos } from '../videos';
import { images } from '../images';

const models = normalizeCatalog('image', [
    { id: 'google/older', name: 'Nano Banana 2', created: 1 },
    { id: 'other/banana', name: 'Banana', created: 3 },
    { id: 'google/new', name: 'Nano Banana 3', created: 2, supported_parameters: {
        resolution: { type: 'enum', values: ['2K', '4K'] }, input_references: { type: 'range', min: 0, max: 1 },
    } },
]);

it('excludes unusable defaults without rejecting models with missing or mixed format metadata', () => {
    const rows = normalizeCatalog('image', [
        { id: 'test/vector', name: 'Vector', created: 1, supported_parameters: { output_format: { type: 'enum', values: ['svg'] } } },
        { id: 'test/mixed', name: 'Mixed', created: 1, supported_parameters: { output_format: { type: 'enum', values: ['png', 'svg'] } } },
        { id: 'test/plain', name: 'Plain', created: 1 },
    ]);
    expect(() => selectModel(rows, 'test/vector')).toThrow('unavailable');
    expect(rows.map(m => m.id)).toEqual(['test/mixed', 'test/plain']);
    expect(rows[0]!.parameters.output_format?.values).toEqual(['png']);
    const video = normalizeCatalog('video', ['video', 'audio', 'text'].map(type => ({
        id: 'test/' + type, name: type, created: 1, required_input_modalities: [type],
    })));
    expect(video.map(m => m.id)).toEqual(['test/text']);
});

it('preflights known reference dimensions before submitting', () => {
    const model = { ...models[0]!, parameters: { input_references: { type: 'range', min_edge: 256, max_pixels: 1048576 } } };
    expect(() => checkReferenceSize(model, 1024, 250)).toThrow('256');
    expect(() => checkReferenceSize(model, 1025, 1024)).toThrow('1048576');
    checkReferenceSize(model, 1024, 1024);
    checkReferenceSize(model);
});

it('groups by provider and ranks family matches by release date, with exact ID precedence', () => {
    expect(searchModels('image', models, 'latest NanoBanana', 'GOOGLE').providers.google).toMatchObject([
        { id: 'google/new', parameters: { resolution: ['2K', '4K'] } }, { id: 'google/older' },
    ]);
    expect(searchModels('image', models, 'banana').total).toBe(3);
    expect(searchModels('image', models, 'google/older').total).toBe(1);
    expect(searchModels('image', models, 'missing').total).toBe(0);
    expect(() => selectModel(models, 'wrong/model')).toThrow('unavailable');
});

it('prefers typed output descriptors to legacy support flags without losing input limits', () => {
    const rows = normalizeCatalog('image', [{ id: 'test/seed', name: 'Seed', created: 1,
        supported_parameters: { seed: { type: 'boolean' }, input_references: { type: 'range', max: 2 } },
        output_modalities: [{ type: 'image', supported_parameters: { seed: { type: 'integer' } } }],
    }]);
    expect(searchModels('image', rows).providers.test).toMatchObject([
        { parameters: { seed: { type: 'integer', min: 0, max: 2147483647 } }, references: { max: 2 }, actions: ['generate', 'edit'] },
    ]);
});

it('preserves the chosen image model and validates resolution and reference bounds', () => {
    const model = selectModel(models, 'google/new');
    const args = { prompt: 'cabin', model: model.id, resolution: '4K' };
    checkCapabilities(model, args);
    expect(images.build(args, vi.fn())).toMatchObject(args);
    expect(() => checkCapabilities(model, { resolution: '8K' })).toThrow('resolution');
    expect(() => checkCapabilities(model, { references: ['a', 'b'] })).toThrow('reference');
});

it('omits Seedream 4.5 sizes below its pixel minimum even when the catalog advertises them', () => {
    const [model] = normalizeCatalog('image', [{ id: images.defaultModel, name: 'Seedream', created: 1,
        supported_parameters: { resolution: { type: 'enum', values: ['1K', '2K', '4K'] } } }]);
    expect(model!.parameters.resolution?.values).toEqual(['2K', '4K']);
    expect(() => checkCapabilities(model!, { resolution: '1K' })).toThrow('2K, 4K');
    expect(images.build({ prompt: 'cat', model: model!.id }, vi.fn())).not.toHaveProperty('resolution');
});

it('uses video output descriptors and avoids injecting defaults from another model', () => {
    const [model] = normalizeCatalog('video', [{ id: 'google/veo', name: 'Veo', created: 10,
        supported_frame_images: ['first_frame'], output_modalities: [{ type: 'video', supported_parameters: {
            duration: { type: 'enum', values: [4, 6, 8] }, generate_audio: { type: 'boolean' },
        } }] }]);
    const args = { model: model!.id, prompt: 'snow', duration: 6, generateAudio: false };
    checkCapabilities(model!, args);
    expect(videos.build(args, vi.fn())).toEqual({ model: args.model, prompt: 'snow', duration: 6, generate_audio: false });
    expect(() => checkCapabilities(model!, { duration: 5 })).toThrow('duration');
    expect(() => checkCapabilities(model!, { lastFrame: 'a' })).toThrow('last frame');
    expect(() => checkCapabilities(model!, { source: 'a', action: 'edit' })).toThrow('video input');
});

it('looks up the dated HeyGen slug and restricts duration to the intersection of tool and model limits', () => {
    const slug = 'heygen/heygen-video-1-20260930';
    const rows = normalizeCatalog('video', [{ id: 'heygen/heygen-video-1', canonical_slug: slug,
        name: 'HeyGen', created: 1, input_modalities: [{ type: 'video' }, { type: 'text' }],
        supported_parameters: { duration: { type: 'enum', values: [5, 6, 20, 21, 30] } } }]);
    expect(searchModels('video', rows, slug)).toMatchObject({ total: 1, providers: {
        heygen: [{ parameters: { duration: [5, 6, 20] }, actions: ['generate'], inlineVideo: false }],
    } });
    const model = selectModel(rows, slug);
    expect(modelRules('video', model)).toMatchObject({
        model: 'heygen/heygen-video-1', inlineVideo: false, requiresHostedVideo: true,
        options: { duration: { values: [5, 6, 20] } },
    });
    expect(() => checkCapabilities(model, { duration: 2 })).toThrow('supports duration');
    expect(() => checkCapabilities(model, { videoReference: 'latest:video' })).toThrow('hosted');
});

it('coalesces requests, partitions cache keys, expires after five minutes and recovers on failure', async () => {
    const cached = cachedCatalog();
    const load = vi.fn(async () => models);
    await Promise.all([cached('a', load), cached('a', load)]);
    expect(load).toHaveBeenCalledOnce();
    await cached('b', load);
    await expect(cached('c', async () => { throw new Error('offline'); })).rejects.toThrow();
    await cached('c', load);
    vi.useFakeTimers();
    try { vi.advanceTimersByTime(301000); await cached('a', load); }
    finally { vi.useRealTimers(); }
    expect(load).toHaveBeenCalledTimes(4);
});
