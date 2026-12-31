import { describe, expect, it } from 'vitest';
import {
    listRegisteredMessageActionIds,
    registerMessageAction,
    unregisterMessageAction,
    useMessageActions,
    type ChatMessageAction,
} from '../chat/useMessageActions';
import {
    listRegisteredHeaderActionIds,
    registerHeaderAction,
    unregisterHeaderAction,
    useHeaderActions,
    type HeaderAction,
    type HeaderActionEntry,
} from '../sidebar/useHeaderActions';
import {
    listRegisteredComposerActionIds,
    registerComposerAction,
    unregisterComposerAction,
    useComposerActions,
    type ComposerAction,
    type ComposerActionEntry,
} from '../sidebar/useComposerActions';
import type { DifferentialSurfaceFixture } from '../../../tests/plugin-runtime/differential-surface-harness';
import { clear, compareProfile, reactiveAdapter } from './surface-adapter.fixture';

describe('first-wave contribution surface adapters', () => {
    it('matches the message-action profile', () => {
        const fixture: DifferentialSurfaceFixture<ChatMessageAction> = {
            profileId: 'registry.message-actions',
            registrations: [
                { id: 'b', icon: 'b', tooltip: 'first', showOn: 'both', handler: () => {} },
                { id: 'b', icon: 'b', tooltip: 'replacement', showOn: 'both', handler: () => {} },
                { id: 'a', icon: 'a', tooltip: 'default', showOn: 'assistant', handler: () => {} },
                { id: 'early', order: 100, icon: 'e', tooltip: 'early', showOn: 'both', handler: () => {} },
                { id: 'user-only', icon: 'u', tooltip: 'user', showOn: 'user', handler: () => {} },
            ],
            disposeRegistrations: [0],
        };
        const actual = compareProfile({
            surface: 'message-actions',
            fixture,
            adapter: () => reactiveAdapter(
                useMessageActions({ role: 'assistant' }),
                registerMessageAction,
                unregisterMessageAction
            ),
            getId: (value) => value.id,
            getProjectedId: (value) => value.id,
            identityValue: (value) => value,
            projectValue: (value) => ({ id: value.id, tooltip: value.tooltip, order: value.order ?? 200 }),
            clear: () => clear(listRegisteredMessageActionIds, unregisterMessageAction),
        });
        expect(actual.projectedIds).toEqual(['early', 'a', 'b']);
    });

    it('matches header visibility, disabled, ordering, and return behavior', () => {
        const fixture: DifferentialSurfaceFixture<HeaderAction> = {
            profileId: 'registry.header-actions',
            registrations: [
                { id: 'z', icon: 'first', handler: () => {} },
                { id: 'z', icon: 'replacement', disabled: () => true, handler: () => {} },
                { id: 'a', icon: 'a', handler: () => {} },
                { id: 'hidden', icon: 'h', visible: () => false, handler: () => {} },
            ],
            disposeRegistrations: [0],
        };
        const actual = compareProfile({
            surface: 'header-actions',
            fixture,
            adapter: () => reactiveAdapter(
                useHeaderActions(),
                registerHeaderAction,
                unregisterHeaderAction
            ),
            getId: (value) => value.id,
            getProjectedId: (value: HeaderActionEntry) => value.action.id,
            identityValue: (value: HeaderActionEntry) => value.action,
            projectValue: (value: HeaderActionEntry) => ({
                id: value.action.id,
                icon: value.action.icon,
                disabled: value.disabled,
            }),
            clear: () => clear(listRegisteredHeaderActionIds, unregisterHeaderAction),
        });
        expect(actual.projectedValues).toEqual([
            { id: 'a', icon: 'a', disabled: false },
            { id: 'z', icon: 'replacement', disabled: true },
        ]);
    });

    it('matches composer stable order-only ties and context evaluation', () => {
        const fixture: DifferentialSurfaceFixture<ComposerAction> = {
            profileId: 'registry.composer-actions',
            registrations: [
                { id: 'z', icon: 'first', handler: () => {} },
                { id: 'z', icon: 'replacement', disabled: () => true, handler: () => {} },
                { id: 'a', icon: 'a', handler: () => {} },
                { id: 'hidden', icon: 'h', visible: () => false, handler: () => {} },
            ],
            disposeRegistrations: [0],
        };
        const actual = compareProfile({
            surface: 'composer-actions',
            fixture,
            adapter: () => reactiveAdapter(
                useComposerActions(),
                registerComposerAction,
                unregisterComposerAction
            ),
            getId: (value) => value.id,
            getProjectedId: (value: ComposerActionEntry) => value.action.id,
            identityValue: (value: ComposerActionEntry) => value.action,
            projectValue: (value: ComposerActionEntry) => ({
                id: value.action.id,
                icon: value.action.icon,
                disabled: value.disabled,
            }),
            clear: () => clear(listRegisteredComposerActionIds, unregisterComposerAction),
        });
        expect(actual.projectedValues).toEqual([
            { id: 'z', icon: 'replacement', disabled: true },
            { id: 'a', icon: 'a', disabled: false },
        ]);
    });
});
