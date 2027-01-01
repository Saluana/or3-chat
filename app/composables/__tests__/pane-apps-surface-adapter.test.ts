import { describe, expect, it, vi } from 'vitest';
import type { Component } from 'vue';
import {
    usePaneApps,
    type PaneAppDef,
} from '../core/usePaneApps';
import type { DifferentialSurfaceFixture } from '../../../tests/plugin-runtime/differential-surface-harness';
import { compareProfile, reactiveAdapter } from './surface-adapter.fixture';

function clear() {
    const paneApps = usePaneApps();
    for (const app of paneApps.listPaneApps.value) {
        paneApps.unregisterPaneApp(app.id);
    }
}

function adapter() {
    const paneApps = usePaneApps();
    return reactiveAdapter(
        paneApps.listPaneApps,
        paneApps.registerPaneApp,
        paneApps.unregisterPaneApp
    );
}

describe('pane apps contribution adapter', () => {
    it('matches validation, normalization, stable ties, getters, and exact ownership', () => {
        const componentZ = { name: 'Z' } as Component;
        const componentReplacement = { name: 'Replacement' } as Component;
        const loader = async () => ({ name: 'AsyncPane' });
        const createInitialRecord = async () => ({ id: 'created' });
        const fixture: DifferentialSurfaceFixture<PaneAppDef> = {
            profileId: 'registry.pane-apps',
            registrations: [
                { id: 'Bad ID', label: 'Pane', component: {} },
                { id: 'valid', label: '', component: {} },
                { id: 'z-pane', label: 'Original', component: componentZ },
                {
                    id: 'a-pane',
                    label: 'Async',
                    component: loader,
                    postType: 'custom-post',
                    createInitialRecord,
                },
                {
                    id: 'z-pane',
                    label: 'Replacement',
                    component: componentReplacement,
                },
            ],
            disposeRegistrations: [2],
        };
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        const actual = compareProfile({
            surface: 'pane-apps',
            fixture,
            adapter,
            clear,
            verifySelected() {
                const paneApps = usePaneApps();
                expect(paneApps.getPaneApp('z-pane')?.label).toBe('Replacement');
                expect(paneApps.getPaneApp('missing-pane')).toBeUndefined();
            },
            getId: (app) => app.id,
            projectValue: (app) => ({
                id: app.id,
                label: app.label,
                order: app.order,
                componentIdentity:
                    app.component === componentReplacement ||
                    app.component === loader,
                postType: app.postType,
                callbackIdentity: app.createInitialRecord === createInitialRecord,
            }),
        });
        expect(actual.projectedIds).toEqual(['z-pane', 'a-pane']);
        expect(actual.exceptions.map((error) => error.message)).toEqual([
            'App id must be lowercase alphanumeric with hyphens',
            'Label is required',
        ]);
        expect(actual.registerReturns.slice(2).every(
            (value) => value.kind === 'registration-handle'
        )).toBe(true);
        expect(actual.disposeReturns).toEqual([
            { kind: 'boolean', value: false },
        ]);
        expect(actual.projectedValues).toEqual([
            {
                id: 'z-pane',
                label: 'Replacement',
                order: 200,
                componentIdentity: true,
                postType: undefined,
                callbackIdentity: false,
            },
            {
                id: 'a-pane',
                label: 'Async',
                order: 200,
                componentIdentity: false,
                postType: 'custom-post',
                callbackIdentity: true,
            },
        ]);

        consoleError.mockRestore();
    });
});
