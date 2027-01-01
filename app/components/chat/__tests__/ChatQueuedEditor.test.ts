import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ChatQueuedEditor from '../ChatQueuedEditor.vue';

// Queue state tests cannot observe native composition, keyboard default
// prevention or the unsaved textarea value owned by this component.
describe('queued message keyboard editing', () => {
    function open() {
        return mount(ChatQueuedEditor, {
            props: { item: { text: 'original', fileNames: [] } },
            global: { stubs: { UButton: true } },
        });
    }

    it('keeps unsaved text when Escape dismisses an IME candidate', async () => {
        const wrapper = open();
        const field = wrapper.get('textarea');
        await field.setValue('keep this correction');
        const escape = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
        field.element.dispatchEvent(escape);
        expect(escape.defaultPrevented).toBe(false);
        expect(wrapper.emitted('finish')).toBeUndefined();
        await field.trigger('keydown', { key: 'Escape' });
        expect(wrapper.emitted('finish')).toEqual([[]]);
        wrapper.unmount();
    });

    it.each(['ctrlKey', 'metaKey'])('saves the edited text with %s and Enter only when ready', async modifier => {
        const wrapper = open();
        const field = wrapper.get('textarea');
        const shortcut = { key: 'Enter', [modifier]: true };
        await field.setValue(' ');
        await field.trigger('keydown', shortcut);
        await field.setValue('correction');
        await field.trigger('keydown', { ...shortcut, isComposing: true });
        await field.trigger('keydown', { key: 'Enter' });
        await wrapper.setProps({ busy: true });
        await field.trigger('keydown', shortcut);
        expect(wrapper.emitted('finish')).toBeUndefined();
        await wrapper.setProps({ busy: false });
        await field.trigger('keydown', shortcut);
        expect(wrapper.emitted('finish')).toEqual([['correction']]);
        wrapper.unmount();
    });
});
