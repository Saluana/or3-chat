/**
 * Merges a component's base utility classes with a theme override's `class`.
 *
 * Nuxt UI recipes already resolve conflicts with tailwind-merge. Plain
 * elements themed through `useThemeOverrides({ isNuxtUI: false })` used to
 * concatenate both lists, so a conflicting utility won or lost by its
 * position in the generated stylesheet and themes had to `!`-suffix every
 * utility they changed. Merging lets the override's utility replace the
 * base one, the same way it does for Nuxt UI components.
 */
import { twMerge, type ClassNameValue } from 'tailwind-merge';

type OverrideClass = ClassNameValue | Record<string, boolean> | OverrideClass[];

function toClassList(value: OverrideClass): ClassNameValue {
    if (Array.isArray(value)) return value.map(toClassList);
    if (value && typeof value === 'object') {
        return Object.entries(value)
            .filter(([, enabled]) => enabled)
            .map(([name]) => name)
            .join(' ');
    }
    return value;
}

export function mergeOverrideClasses(base: string, override?: unknown): string {
    if (override === undefined || override === null || override === '') return base;
    return twMerge(base, toClassList(override as OverrideClass));
}
