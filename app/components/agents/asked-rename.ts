import type { InjectionKey, Ref } from 'vue';

/** Set where something outside the page can ask for an agent's name to be edited. `done` follows Save and Cancel. */
export const askedRename: InjectionKey<{ id: Readonly<Ref<string>>; done: () => void }> = Symbol('asked-rename');
