import { afterEach, expect, it } from 'vitest';
import { defineComponent } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import ExplorerMoveDialog from '../ExplorerMoveDialog.vue';

const Button = defineComponent({
    props: ['label'],
    template: '<button><slot />{{ label }}</button>',
});
const Input = defineComponent({
    props: ['modelValue', 'size'],
    emits: ['update:modelValue'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
let wrapper: VueWrapper | undefined;
afterEach(() => wrapper?.unmount());

// Creating a folder survives closing the dialog; its completion belongs to that
// opening, never a subsequent selection or a new in-progress create operation.
it.each(['success', 'failure'] as const)('ignores a previous opening\'s folder %s', async result => {
    let resolve!: (id: string) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<string>((done, fail) => { resolve = done; reject = fail; });
    wrapper = mount(ExplorerMoveDialog, {
        props: { modelValue: true, label: 'Files', folders: [], busy: false, createFolder: () => pending },
        global: { stubs: {
            AppModal: { template: '<div><slot /><slot name="footer" /></div>' },
            UButton: Button, UInput: Input, UAlert: { props: ['description'], template: '<p role="alert">{{ description }}</p>' },
        } },
    });
    await wrapper.get('button').trigger('click');
    await wrapper.get('input[aria-label="Folder name"]').setValue('Old folder');
    await wrapper.get('form').trigger('submit');
    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ modelValue: true });
    if (result === 'success') resolve('old-folder');
    else reject(new Error('Old create failed'));
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    const buttons = wrapper.findAll('button');
    await buttons[buttons.length - 1]!.trigger('click');
    expect(wrapper.emitted('move')).toEqual([[null]]);
});

it('can leave a failed folder creation and move to the chosen destination', async () => {
    wrapper = mount(ExplorerMoveDialog, {
        props: { modelValue: true, label: 'Files', folders: [{ id: 'research', path: 'Research' }], busy: false,
            createFolder: async () => { throw new Error('Already exists'); } },
        global: { stubs: {
            AppModal: { template: '<div><slot /><slot name="footer" /></div>' },
            UButton: Button, UInput: Input, UAlert: { props: ['description'], template: '<p role="alert">{{ description }}</p>' },
        } },
    });
    await wrapper.get('input[value="research"]').setValue();
    await wrapper.get('button').trigger('click');
    await wrapper.get('input[aria-label="Folder name"]').setValue('Existing');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.text()).toContain('Already exists');
    const button = (label: string) => wrapper!.findAll('button').find(item => item.text() === label)!;
    await button('Cancel folder creation').trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await button('Move').trigger('click');
    expect(wrapper.emitted('move')).toEqual([['research']]);
});

function moveDialog(createFolder = async (_name: string, _parent: string | null) => 'created') {
    const folders = [{ id: 'notes', path: 'Notes' }, { id: 'art', path: 'Art' }];
    const dialog = wrapper = mount(ExplorerMoveDialog, {
        props: { modelValue: true, label: 'Files', folders, busy: false, createFolder },
        global: { stubs: {
            AppModal: { template: '<div><slot /><slot name="footer" /></div>' },
            UButton: Button, UInput: Input, UAlert: true,
        } },
    });
    const button = (label: string) => dialog.findAll('button').find(item => item.text() === label)!;
    const search = dialog.get('input[aria-label="Find destination folder"]');
    return { dialog, folders, button, search };
}

it('blocks a filtered-out destination without silently moving to root', async () => {
    const { dialog, search, button } = moveDialog();
    await dialog.get('input[value="notes"]').setValue();
    await search.setValue('Art');
    expect(dialog.find('input[value="notes"]').exists()).toBe(false);
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toBeUndefined();
    expect(button('Move').attributes('disabled')).toBeDefined();
    await search.setValue('');
    expect((dialog.get('input[value="notes"]').element as HTMLInputElement).checked).toBe(true);
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toEqual([['notes']]);
});

it('blocks both operations when a peer removes the chosen parent during folder creation', async () => {
    const parents: (string | null)[] = [];
    const { dialog, folders, button } = moveDialog(async (_name, parent) => { parents.push(parent); return 'created'; });
    await dialog.get('input[value="notes"]').setValue();
    await button('New folder in Notes').trigger('click');
    await dialog.get('input[aria-label="Folder name"]').setValue('Reports');
    await dialog.setProps({ folders: folders.slice(1) });
    await dialog.get('form').trigger('submit');
    expect(parents).toEqual([]);
    await button('Cancel folder creation').trigger('click');
    expect(button('Move').attributes('disabled')).toBeDefined();
    await dialog.get('input[value="art"]').setValue();
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toEqual([['art']]);
});

it('shows the newly created destination before refresh and retires it on deletion', async () => {
    const { dialog, folders, button } = moveDialog();
    await dialog.get('input[value="notes"]').setValue();
    await button('New folder in Notes').trigger('click');
    await dialog.get('input[aria-label="Folder name"]').setValue('Reports');
    await dialog.get('form').trigger('submit');
    await flushPromises();
    expect(dialog.text()).toContain('Notes / Reports');
    expect((dialog.get('input[value="created"]').element as HTMLInputElement).checked).toBe(true);
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toEqual([['created']]);
    await dialog.setProps({ folders: [...folders, { id: 'created', path: 'Reports renamed' }] });
    expect(dialog.findAll('input[value="created"]')).toHaveLength(1);
    await dialog.setProps({ folders });
    expect(button('Move').attributes('disabled')).toBeDefined();
    expect(dialog.text()).not.toContain('Notes / Reports');
});

it.each(['during creation', 'after creation'])('retires the new target when refresh skips straight to deletion %s', async timing => {
    let release!: (id: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const { dialog, folders, button } = moveDialog(() => pending);
    await button('New folder in Files root').trigger('click');
    await dialog.get('input[aria-label="Folder name"]').setValue('Short lived');
    await dialog.get('form').trigger('submit');
    if (timing === 'during creation') await dialog.setProps({ folders: [...folders] });
    release('deleted');
    await flushPromises();
    if (timing === 'after creation') {
        expect(dialog.find('input[value="deleted"]').exists()).toBe(true);
        await dialog.setProps({ folders: [...folders] });
    }
    expect(dialog.find('input[value="deleted"]').exists()).toBe(false);
    expect(button('New folder').attributes('disabled')).toBeDefined();
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toBeUndefined();
    await dialog.get('input[value="notes"]').setValue();
    await button('Move').trigger('click');
    expect(dialog.emitted('move')).toEqual([['notes']]);
});
