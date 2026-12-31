import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { watch, type Ref } from 'vue';
import type { PluginContributionSurfaceId } from '~~/shared/plugins/contribution-surfaces';
import { createContributionSurfaceSelection, getContributionSurfaceSelection } from '../plugins/contribution-surface-selection';
import {
    captureDifferentialSurface,
    compareDifferentialSurfaces,
    requireCompatibilityProfile,
    type CompatibilityProfileDocument,
    type DifferentialSurfaceAdapter,
    type DifferentialSurfaceFixture,
} from '../../../tests/plugin-runtime/differential-surface-harness';

const profiles = JSON.parse(
    readFileSync(
        resolve(process.cwd(), 'planning/complete/plugin-runtime-v2/compatibility-profiles.json'),
        'utf8'
    )
) as CompatibilityProfileDocument;

export function requireProfile(id: string) {
    return requireCompatibilityProfile(profiles, id);
}

export function surfaceSelector(surface: PluginContributionSurfaceId) {
    return (enabled: boolean) => {
        vi.stubGlobal(
            '__or3ContributionSurfaceSelection',
            createContributionSurfaceSelection(enabled ? [surface] : [])
        );
        expect(getContributionSurfaceSelection().isSelected(surface)).toBe(enabled);
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

export function clear(ids: () => string[], unregister: (id: string) => void) {
    for (const id of ids()) unregister(id);
}

export function reactiveAdapter<T, P>(
    items: Readonly<Ref<readonly P[]>>,
    register: (value: T) => unknown,
    unregister: (id: string) => unknown
): DifferentialSurfaceAdapter<T, P> {
    return {
        register,
        unregister,
        snapshot: () => items.value,
        subscribe: (listener) => watch(items, listener, { flush: 'sync' }),
    };
}

export function compareProfile<T, P = T>(input: {
    surface: PluginContributionSurfaceId;
    fixture: DifferentialSurfaceFixture<T>;
    adapter: () => DifferentialSurfaceAdapter<T, P>;
    getId: (value: T) => string;
    getProjectedId?: (value: P) => string;
    identityValue?: (value: P) => unknown;
    projectValue: (value: P) => unknown;
    clear: () => void;
    verifySelected?: () => void;
}) {
    requireProfile(input.fixture.profileId);
    const select = surfaceSelector(input.surface);
    function capture(enabled: boolean) {
        select(enabled);
        input.clear();
        try {
            // Construct after selection so each observer reads its own registry.
            const result = captureDifferentialSurface({ ...input, adapter: input.adapter() });
            if (enabled) input.verifySelected?.();
            return result;
        } finally {
            input.clear();
        }
    }
    try {
        const expected = capture(false);
        const actual = capture(true);
        expect(compareDifferentialSurfaces(expected, actual)).toEqual([]);
        return actual;
    } finally {
        select(false);
    }
}
