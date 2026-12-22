import { expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import TemplateParagraphEditor from '../TemplateParagraphEditor.vue';

function pasteInto(value: string, maxlength: number, text: string) {
    const wrapper = mount(TemplateParagraphEditor, { props: { value, maxlength, label: 'Intro', placeholder: '' } });
    const event = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
        clipboardData: { getData: (type: string) => type === 'text/plain' ? text : '', types: ['text/plain'], files: [] },
    });
    wrapper.get('[role="textbox"]').element.dispatchEvent(event);
    const update = wrapper.emitted('update')?.at(-1)?.[0];
    wrapper.unmount();
    return update;
}

it('keeps the part of a long paste that fits', () => {
    expect(pasteInto('', 5, 'abcdefgh')).toBe('abcde');
    expect(pasteInto('', 3, 'ab😀')).toBe('ab');
    expect(pasteInto('full', 4, 'more')).toBeUndefined();
});

it('stores Windows line endings as single line breaks', () => {
    expect(pasteInto('', 50, 'one\r\ntwo')).toBe('one\ntwo');
});
