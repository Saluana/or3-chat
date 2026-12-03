import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import type { startVoiceCapture } from '~/composables/plugins/voice-capture';
import { providePaneAudio } from '~/composables/plugins/portable-pane-audio';
import PortableAudioCapture from '../PortableAudioCapture.vue';

// A synthetic device ends a take. The control still owns all save/discard decisions.
const device = vi.hoisted(() => ({
    start: vi.fn<typeof startVoiceCapture>(),
    save: vi.fn(async () => ({ id: 'workspace-file-note', name: 'Interview.wav' })),
}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ app: { baseURL: '/' } }) }));
vi.mock('~/composables/plugins/voice-capture', () => ({ startVoiceCapture: device.start }));
vi.mock('~/composables/plugins/portable-recordings', () => ({
    captureRecordingScope: (assertCurrent: () => void) => ({ assertCurrent }), saveRecording: device.save,
}));

describe('portable review-mode microphone control', () => {
    it('discards an unapproved take and saves the next take only after confirmation', async () => {
        const saved = vi.fn();
        device.start.mockImplementation(async ({ onEnd }) => ({
            pause() {},
            stop() { onEnd({ blob: new Blob(['audio'], { type: 'audio/wav' }), durationMs: 1250 }, 'stop'); },
        }));
        const wrapper = mount(defineComponent({
            setup() {
                providePaneAudio();
                return () => h(PortableAudioCapture, {
                    node: { type: 'audio.capture', id: 'interview', label: 'Interview microphone', saveMode: 'review' },
                    assertCurrent() {}, filename: 'Interview', onSaved: saved,
                });
            },
        }), { global: { stubs: { UIcon: true } } });
        async function click(label: string) {
            const button = wrapper.findAll('button').find(item => item.text() === label);
            if (!button) throw new Error('Missing control: ' + label + ' in ' + wrapper.text());
            await button.trigger('click');
            await flushPromises();
        }
        try {
            await flushPromises();
            await click('Record');
            await click('Stop');
            await click('Discard');
            expect(device.save).not.toHaveBeenCalled();
            await click('Record');
            await click('Stop');
            expect(device.save).not.toHaveBeenCalled();
            await click('Save to Files');
            expect(device.save).toHaveBeenCalledOnce();
            expect(saved).toHaveBeenCalledWith('workspace-file-note');
        } finally { wrapper.unmount(); }
    });
});
