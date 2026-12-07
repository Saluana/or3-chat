import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { startVoiceCapture, VoiceCapture } from '~/composables/plugins/voice-capture';

const fake = vi.hoisted(() => ({
    start: vi.fn<typeof startVoiceCapture>(),
    save: vi.fn(async (_scope: unknown, file: File) => ({ id: 'clip', name: file.name })),
}));
vi.mock('~/composables/plugins/voice-capture', () => ({ startVoiceCapture: fake.start }));
vi.mock('~/composables/plugins/portable-recordings', () => ({
    captureRecordingScope: (assertCurrent: () => void) => ({ assertCurrent }),
    listRecordings: async () => [], readRecordingAudio: vi.fn(), saveRecording: fake.save,
}));
vi.mock('#imports', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useRuntimeConfig: () => ({ app: { baseURL: '/' }, public: {} }),
}));

import PortableAudioRecorder from '../PortableAudioRecorder.vue';

let wrapper: VueWrapper;
const button = (name: string) => wrapper.findAll('button').find((item) => item.text() === name);

beforeEach(async () => {
    vi.clearAllMocks();
    wrapper = mount(PortableAudioRecorder, { props: { assertCurrent: () => {} }, global: { stubs: { UIcon: true } } });
    await flushPromises();
});
afterEach(() => wrapper.unmount());

it('cancels a microphone request when access pauses, even if permission arrives later', async () => {
    let allow!: (device: VoiceCapture) => void;
    fake.start.mockReturnValue(new Promise((resolve) => { allow = resolve; }));
    await button('Record')!.trigger('click');
    await wrapper.setProps({ paused: true });
    expect(fake.start.mock.calls[0]![0].signal.aborted).toBe(true);
    allow({ pause() {}, stop() {} });
    await flushPromises();
    expect(button('Stop & save')).toBeUndefined();
    expect(button('Record')!.attributes('disabled')).toBeDefined();
    expect(fake.save).not.toHaveBeenCalled();
});

it.each(['recording', 'held'])('finishes and saves a %s take once when access pauses', async (state) => {
    const stop = vi.fn();
    fake.start.mockResolvedValue({ pause() {}, stop });
    await button('Record')!.trigger('click');
    await flushPromises();
    if (state === 'held') await button('Pause')!.trigger('click');
    await wrapper.setProps({ paused: true });
    expect(stop).toHaveBeenCalledOnce();
    fake.start.mock.calls[0]![0].onEnd({ blob: new Blob(['take']), durationMs: 1200 }, 'stop');
    await flushPromises();
    expect(fake.save).toHaveBeenCalledOnce();
    expect(wrapper.text()).toContain('to Files.');
    expect(button('Record')!.attributes('disabled')).toBeDefined();
});
