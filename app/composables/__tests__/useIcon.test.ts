import { computed, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { IconRegistry } from '../../theme/_shared/icon-registry';
import { useIcon } from '../useIcon';

let registry = new IconRegistry();
vi.mock('#app', () => ({ useNuxtApp: () => ({ $iconRegistry: registry }) }));

it('shares static icons only within the injected registry and tracks individual glyphs', () => {
    const first = registry;
    const trash = useIcon('ui.trash');
    expect(useIcon('ui.trash')).toBe(trash);
    const read = vi.fn(() => first.resolve('ui.trash'));
    const observed = computed(read);
    const initial = observed.value;
    const token = ref<'ui.trash' | 'ui.edit'>('ui.edit');
    const dynamic = useIcon(token);
    const getter = useIcon(() => token.value);
    first.registerTheme('a', { 'ui.edit': 'a:edit' });
    first.setActiveTheme('a');
    expect(dynamic.value).toBe('a:edit');
    expect(getter.value).toBe('a:edit');
    expect(observed.value).toBe(initial);
    expect(read).toHaveBeenCalledOnce();
    first.registerTheme('a', { 'ui.trash': 'a:trash' });
    token.value = 'ui.trash';
    expect(dynamic.value).toBe('a:trash');
    expect(getter.value).toBe('a:trash');
    expect(trash.value).toBe('a:trash');
    registry = new IconRegistry();
    const second = useIcon('ui.trash');
    expect(second).not.toBe(trash);
    registry.hydrate({ activeTheme: 'b', themes: { b: { 'ui.trash': 'b:trash' } } });
    expect(second.value).toBe('b:trash');
    expect(trash.value).toBe('a:trash');
    first.unregisterTheme('a');
    expect(trash.value).toBe(initial);
});
