import { afterEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import * as transport from '~/composables/agents/agentTransport';
import * as contract from '~~/packages/agent-link/src/contract';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import AgentMessageMedia from '../AgentMessageMedia.vue';

let reveal: () => void;
vi.mock('@vueuse/core', async importOriginal => ({
    ...await importOriginal<typeof import('@vueuse/core')>(),
    useIntersectionObserver: (_target: unknown, observe: (entries: { isIntersecting: boolean }[]) => void) => {
        reveal = () => observe([{ isIntersecting: true }]);
    },
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
enableAutoUnmount(afterEach);
afterEach(() => { vi.restoreAllMocks(); });

it('keeps the compact image frame while loading, retrying and displaying a preview', async () => {
    const file = { id: '1', mimeType: 'image/png', name: 'photo.png', sizeBytes: 25 };
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Blob());
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const wrapper = mount(AgentMessageMedia, {
        props: { threadId: 'chat', compact: true, file, load },
        global: { stubs: { UIcon: true } },
    });
    const frame = wrapper.get('.agent-preview-frame--compact').element;
    expect(load).not.toHaveBeenCalled();
    reveal();
    await flushPromises();
    await wrapper.get('[aria-label="Retry loading photo.png"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('.agent-preview-frame--compact').element).toBe(frame);
    expect(wrapper.get('img').attributes('src')).toBe('blob:preview');
    await wrapper.get('img').trigger('error');
    expect(wrapper.get('a').attributes('download')).toBe('photo.png');
    wrapper.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
});

it('sends only connector IDs and a type to Quick Look, leaving the download available on failure', async () => {
    const file = { id: 'a001', mimeType: 'application/pdf', name: 'paper.pdf', sizeBytes: 25 };
    const session = createAgentSession({ transport: null });
    vi.spyOn(session, 'loadMedia').mockResolvedValue(new Blob());
    const finder = vi.fn().mockRejectedValue(new Error('offline'));
    vi.spyOn(transport, 'agentClientKind').mockReturnValue('desktop');
    vi.spyOn(contract, 'findDesktopBridge').mockReturnValue({ finder } as unknown as contract.DesktopBridge);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    setAgentSession(session);
    try {
        const wrapper = mount(AgentMessageMedia, {
            props: { threadId: 'chat', compact: false, file },
            global: { stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } } },
        });
        reveal();
        await flushPromises();
        await wrapper.get('[aria-label="Quick Look paper.pdf"]').trigger('click');
        await flushPromises();
        expect(finder).toHaveBeenCalledWith({ threadId: 'chat', mediaId: 'a001', mimeType: 'application/pdf' });
        expect(wrapper.get('[role=alert]').text()).toBe('Preview unavailable');
        expect(wrapper.get('a').attributes('download')).toBe('paper.pdf');
    } finally {
        setAgentSession(null);
    }
});

it.each([
    ['photo.png', 'image/png', 'img'],
    ['clip.mp4', 'video/mp4', 'video'],
    ['sound.mp3', 'audio/mpeg', 'audio'],
    ['project.zip', 'application/zip', ''],
    ['drawing.svg', 'image/svg+xml', ''],
])('offers a named download for %s even when playback fails', async (name, mimeType, player) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:file');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const wrapper = mount(AgentMessageMedia, {
        props: { threadId: 'chat', compact: false, file: { id: 'f', name, mimeType, sizeBytes: 3 },
            load: async () => new Blob() },
        global: { stubs: { UIcon: true } },
    });
    reveal();
    await flushPromises();
    const download = () => wrapper.get('a[download]');
    expect(download().attributes('download')).toBe(name);
    expect(download().attributes('hidden')).toBeUndefined();
    if (player) {
        expect(wrapper.get(player).attributes('src')).toBe('blob:file');
        if (player !== 'img') expect(wrapper.get(player).attributes('controls')).toBeDefined();
        await wrapper.get(player).trigger('error');
    }
    expect(wrapper.find('video,audio,img').exists()).toBe(false);
    expect(download().attributes('href')).toBe('blob:file');
    expect(download().text()).toContain(name);
});
