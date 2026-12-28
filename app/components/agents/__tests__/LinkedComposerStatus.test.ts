import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick, reactive, ref } from 'vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import LinkedComposerStatus from '../link/LinkedComposerStatus.vue';

const openAgentThread = vi.fn();
const device = reactive({ locked: false, problem: 'Office Mac is asleep.', retryLabel: 'Try again' });
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ openAgentThread }) }));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => device }));

it('only offers offline send for a ready draft and links to the waiting chat without its contents', async () => {
    const state = reactive({
        threads: [{ id: 'other', title: 'Private chat' }],
        held: null as null | { threadId: string },
        readingLocked: false,
    });
    const controller = {
        session: { state, heldPreview: () => 'Private text' },
        thread: ref({ id: 'here' }), banner: ref(null), binding: ref(null),
        hasDraft: ref(true), readingFiles: ref(false), unsupported: ref(false),
    };
    const dock = mount(LinkedComposerStatus, {
        props: { controller: controller as unknown as ReturnType<typeof useAgentComposer> },
        global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
    });
    expect(dock.text()).toContain('Send when it’s back');
    for (const blocked of [controller.readingFiles, controller.unsupported]) {
        blocked.value = true;
        await nextTick();
        expect(dock.text()).not.toContain('Send when it’s back');
        blocked.value = false;
    }
    state.held = { threadId: 'other' };
    await nextTick();
    expect(dock.text()).toContain('Only one can wait offline');
    expect(dock.text()).not.toContain('Private');
    await dock.get('button').trigger('click');
    expect(openAgentThread).toHaveBeenCalledWith('other');
    state.readingLocked = true;
    await nextTick();
    expect(dock.text()).not.toContain('View message');
    state.readingLocked = false;
    device.locked = true;
    state.held.threadId = 'here';
    await nextTick();
    expect(dock.text()).not.toContain('Private');
    dock.unmount();
});
