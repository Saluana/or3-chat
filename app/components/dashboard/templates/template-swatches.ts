import type { InjectionKey, Ref } from 'vue';

export interface TemplateSwatch { label: string; color: string }
/** The workspace theme's colours, offered first by every page colour field. */
export const templateSwatchesKey: InjectionKey<Readonly<Ref<readonly TemplateSwatch[]>>> = Symbol('template-swatches');
export const neutralSwatches: TemplateSwatch[] = [
    { label: 'White', color: '#FFFFFF' },
    { label: 'Light grey', color: '#F4F4F5' },
    { label: 'Dark grey', color: '#3F3F46' },
    { label: 'Black', color: '#111111' },
];
