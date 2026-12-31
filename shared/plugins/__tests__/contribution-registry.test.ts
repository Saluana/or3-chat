import { describe, expect, it, vi } from 'vitest';
import { ActivationTable } from '../activation-table';
import { ContributionRegistry } from '../contribution-registry';

type Item = { id: string; order: number; label: string };

function registry(table = new ActivationTable()) {
    return new ContributionRegistry<Item, { allowed: boolean }, { surface: string }>({
        activationTable: table,
        getId: (value) => value.id,
        normalize: (value) => Object.freeze({ ...value }),
        isVisible: (_value, context) => context.allowed,
        compare: (left, right) => left.order - right.order || left.id.localeCompare(right.id),
        defaultMetadata: () => ({ surface: 'test' }),
        now: () => 123,
    });
}

describe('ContributionRegistry', () => {
    it('keeps managed staging hidden until its owner is current', () => {
        const table = new ActivationTable();
        const contributions = registry(table);
        const owner = Symbol('alpha:1');
        expect(
            contributions.stage({
                owner,
                pluginId: 'alpha',
                generation: 1,
                values: [
                    { value: { id: 'action', order: 10, label: 'Action' } },
                ],
            })
        ).toEqual({ ok: true, count: 1 });

        expect(contributions.snapshot({ allowed: true })).toEqual([]);
        expect(contributions.inspect()[0]).toMatchObject({
            owner,
            pluginId: 'alpha',
            generation: 1,
            visibility: 'managed',
            lifecycleState: 'managed-hidden',
            registeredAt: 123,
        });

        table.publish({ pluginId: 'alpha', expected: undefined, next: owner });
        expect(contributions.snapshot({ allowed: true })).toEqual([
            { id: 'action', order: 10, label: 'Action' },
        ]);
        expect(contributions.inspect()[0]?.lifecycleState).toBe('managed-current');
        expect(contributions.snapshot({ allowed: false })).toEqual([]);
    });

    it('rejects staged conflicts without inserting partial records', () => {
        const contributions = registry();
        const owner = Symbol('owner');
        expect(
            contributions.stage({
                owner,
                pluginId: 'alpha',
                generation: 1,
                values: [
                    { value: { id: 'same', order: 1, label: 'A' } },
                    { value: { id: 'same', order: 2, label: 'B' } },
                ],
            })
        ).toEqual({ ok: false, code: 'duplicate-id', id: 'same' });
        expect(contributions.inspect()).toEqual([]);
    });

    it('keeps legacy records immediately visible and stale handles exact-owner safe', () => {
        const contributions = registry();
        const first = contributions.registerLegacy({
            value: { id: 'same', order: 2, label: 'first' },
        });
        const second = contributions.registerLegacy({
            value: { id: 'same', order: 1, label: 'second' },
        });

        expect(first.dispose()).toBe(false);
        expect(contributions.get('same', { allowed: true })?.label).toBe('second');
        expect(second.dispose()).toBe(true);
        expect(contributions.snapshot({ allowed: true })).toEqual([]);
    });

    it('preserves legacy insertion position when an order-only surface replaces an id', () => {
        const contributions = new ContributionRegistry<Item, void>({
            activationTable: new ActivationTable(),
            getId: (value) => value.id,
            compare: (left, right) => left.order - right.order,
        });
        contributions.registerLegacy({
            value: { id: 'first', order: 200, label: 'original' },
        });
        contributions.registerLegacy({
            value: { id: 'second', order: 200, label: 'second' },
        });
        contributions.registerLegacy({
            value: { id: 'first', order: 200, label: 'replacement' },
        });

        expect(contributions.snapshot(undefined).map((value) => value.id)).toEqual([
            'first',
            'second',
        ]);
        contributions.unregisterLegacy('first');
        const current = contributions.registerLegacy({
            value: { id: 'first', order: 200, label: 'new registration' },
        });
        expect(contributions.snapshot(undefined).map((value) => value.id)).toEqual([
            'second',
            'first',
        ]);
        current.dispose();
        contributions.registerLegacy({ value: { id: 'third', order: 200, label: 'third' } });
        contributions.registerLegacy({ value: { id: 'first', order: 200, label: 're-registered' } });
        expect(contributions.snapshot(undefined).map((value) => value.id)).toEqual(['second', 'third', 'first']);
    });

    it('keeps a failed first registration invisible but preserves its order on retry', () => {
        const now = vi.fn(() => 1).mockImplementationOnce(() => { throw new Error('clock failed'); });
        const contributions = new ContributionRegistry<string>({
            activationTable: new ActivationTable(),
            getId: value => value,
            now,
        });
        expect(() => contributions.registerLegacy({ value: 'a' })).toThrow('clock failed');
        expect(contributions.listLegacyIds()).toEqual([]);
        expect(contributions.projectionRevision).toBe(0);
        contributions.registerLegacy({ value: 'b' });
        contributions.registerLegacy({ value: 'a' });
        expect(contributions.listLegacyIds()).toEqual(['b', 'a']);
        expect(contributions.snapshot(undefined)).toEqual(['a', 'b']);
    });

    it.each(['handle', 'owner', 'batch'])('releases legacy order on %s cleanup without disturbing managed records', (mode) => {
        const table = new ActivationTable();
        const contributions = new ContributionRegistry<{ id: string; label: string }>({
            activationTable: table,
            getId: (value) => value.id,
        });
        const register = (id: string, label = id) => contributions.registerLegacy({ value: { id, label } });
        const labels = () => contributions.snapshot(undefined).map(item => item.label);
        const stale = register('a');
        register('b');
        const managed = Symbol('managed');
        contributions.stage({
            owner: managed,
            pluginId: 'plugin',
            generation: 1,
            values: [{ value: { id: 'a', label: 'managed' } }],
        });
        table.publish({ pluginId: 'plugin', expected: undefined, next: managed });
        expect(labels()).toEqual(['b', 'managed']);

        const current = register('a', 'replacement');
        expect(labels()).toEqual(['replacement', 'b']);
        const listener = vi.fn();
        contributions.subscribe(listener);
        expect(stale.dispose()).toBe(false);
        expect(contributions.removeOwner(stale.owner)).toBe(0);
        if (mode === 'handle') expect(current.dispose()).toBe(true);
        if (mode === 'owner') expect(contributions.removeOwner(current.owner)).toBe(1);
        if (mode === 'batch') expect(contributions.unregisterLegacyBatch(['a', 'a', 'missing'])).toBe(1);
        expect(current.dispose()).toBe(false);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(labels()).toEqual(['b', 'managed']);
        expect(contributions.listLegacyIds()).toEqual(['b']);

        register('a', 'new');
        expect(labels()).toEqual(['b', 'new']);
        expect(contributions.listLegacyIds()).toEqual(['b', 'a']);
    });

    it('removing an old owner cannot remove the current same-id generation', () => {
        const table = new ActivationTable();
        const contributions = registry(table);
        const oldOwner = Symbol('old');
        const newOwner = Symbol('new');
        for (const [owner, generation, label] of [
            [oldOwner, 1, 'old'],
            [newOwner, 2, 'new'],
        ] as const) {
            contributions.stage({
                owner,
                pluginId: 'alpha',
                generation,
                values: [{ value: { id: 'same', order: 1, label } }],
            });
        }
        table.publish({ pluginId: 'alpha', expected: undefined, next: oldOwner });
        table.publish({ pluginId: 'alpha', expected: oldOwner, next: newOwner });

        expect(contributions.removeOwner(oldOwner)).toBe(1);
        expect(contributions.get('same', { allowed: true })?.label).toBe('new');
        expect(contributions.inspect()).toHaveLength(1);
    });

    it('emits one surface publication for a 100-record activation', () => {
        const table = new ActivationTable();
        const contributions = registry(table);
        const owner = Symbol('bulk');
        const listener = vi.fn();
        contributions.subscribe(listener);
        contributions.stage({
            owner,
            pluginId: 'bulk',
            generation: 1,
            values: Array.from({ length: 100 }, (_, index) => ({
                value: { id: `item-${index}`, order: index, label: String(index) },
            })),
        });

        expect(listener).not.toHaveBeenCalled();
        table.publish({ pluginId: 'bulk', expected: undefined, next: owner });

        expect(listener).toHaveBeenCalledTimes(1);
        expect(contributions.projectionRevision).toBe(1);
        expect(contributions.activationRevision).toBe(1);
        expect(contributions.snapshot({ allowed: true })).toHaveLength(100);
    });

    it('removes a legacy batch with one projection publication', () => {
        const contributions = registry();
        contributions.registerLegacy({
            value: { id: 'one', order: 1, label: 'One' },
        });
        contributions.registerLegacy({
            value: { id: 'two', order: 2, label: 'Two' },
        });
        const listener = vi.fn();
        contributions.subscribe(listener);

        expect(
            contributions.unregisterLegacyBatch(['one', 'missing', 'two'])
        ).toBe(2);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(contributions.snapshot({ allowed: true })).toEqual([]);
    });

    it('returns immutable inspection arrays and record wrappers', () => {
        const contributions = registry();
        contributions.registerLegacy({ value: { id: 'alpha', order: 1, label: 'A' } });

        const inspected = contributions.inspect();
        expect(Object.isFrozen(inspected)).toBe(true);
        expect(inspected.every(Object.isFrozen)).toBe(true);
    });
});
