import { assert, describe, expect, it } from 'vitest';
import type { WorkspaceSettingsStore } from '../../../../admin/stores/types';
import {
    MAX_PERSISTENT_AI_RESERVATIONS,
    type PersistentBudgetResult,
    readPersistentPluginAiBudget,
    reservePersistentPluginAiSpend,
    settlePersistentPluginAiSpend,
} from '../persistent-budget-ledger';

function memoryStore(options: {
    readonly withCas?: boolean;
    readonly initial?: string;
    readonly casFailures?: number;
} = {}): WorkspaceSettingsStore {
    const values = new Map<string, string>();
    let forcedRaw = options.initial;
    let casFailures = options.casFailures ?? 0;
    return {
        async get(workspaceId, key) {
            // Let concurrent reservations read the same snapshot before CAS.
            await Promise.resolve();
            if (forcedRaw !== undefined) return forcedRaw;
            return values.get(`${workspaceId}:${key}`) ?? null;
        },
        async set(workspaceId, key, value) {
            values.set(`${workspaceId}:${key}`, value);
        },
        ...(options.withCas !== false
            ? {
                  async compareAndSet(workspaceId: string, key: string, expected: string | null, next: string) {
                      await Promise.resolve();
                      const fullKey = `${workspaceId}:${key}`;
                      const current = forcedRaw ?? values.get(fullKey) ?? null;
                      if (current !== expected) return false;
                      if (casFailures > 0) {
                          casFailures -= 1;
                          return false;
                      }
                      values.set(fullKey, next);
                      forcedRaw = undefined;
                      return true;
                  },
              }
            : {}),
    };
}

const identity = {
    workspaceId: 'ws-1',
    userId: 'user-1',
    pluginId: 'example.plugin',
};

function settlementKeys(result: PersistentBudgetResult) {
    assert(result.ok, 'Expected an admitted reservation');
    const { reservationId, reservationWindowId } = result;
    assert(reservationId, 'Missing reservation ID');
    assert(reservationWindowId !== undefined, 'Missing reservation window');
    expect(reservationWindowId).toBe(result.budget.windowId);
    return { reservationId, reservationWindowId };
}

describe('persistent plugin AI budget ledger', () => {
    it('persists reservations and settlements across activations', async () => {
        const store = memoryStore();
        const now = 1_700_000_000_000;
        await expect(readPersistentPluginAiBudget({ store, ...identity, now, limitUsd: 1 })).resolves.toMatchObject({
            ok: true,
            budget: { spendUsd: 0, reservedUsd: 0 },
        });

        const reservation = await reservePersistentPluginAiSpend({
            store,
            ...identity,
            amountUsd: 0.75,
            limitUsd: 1,
            now,
        });
        expect(reservation).toMatchObject({ budget: { reservedUsd: 0.75 } });

        await expect(
            settlePersistentPluginAiSpend({
                store,
                ...identity,
                ...settlementKeys(reservation),
                actualSpendUsd: 0.5,
                limitUsd: 1,
                now,
            })
        ).resolves.toMatchObject({ ok: true, budget: { spendUsd: 0.5, reservedUsd: 0 } });

        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.6,
                limitUsd: 1,
                now,
            })
        ).resolves.toMatchObject({ ok: false, code: 'budget-exceeded' });
    });

    it('fails closed without provider compare-and-set support', async () => {
        const store = memoryStore({ withCas: false });
        await expect(readPersistentPluginAiBudget({ store, ...identity })).resolves.toMatchObject({
            ok: false,
            code: 'unavailable',
        });
        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.1,
                limitUsd: 1,
            })
        ).resolves.toMatchObject({ ok: false, code: 'unavailable' });
    });

    it('fails closed on corrupt state instead of resetting spend', async () => {
        const store = memoryStore({ initial: '{not-json' });
        await expect(
            readPersistentPluginAiBudget({ store, ...identity, now: 1_700_000_000_000 })
        ).resolves.toMatchObject({ ok: false, code: 'unavailable' });
    });

    it('never overspends when reservations race on one window', async () => {
        const store = memoryStore();
        const now = 1_700_000_000_000;

        const results = await Promise.all(
            Array.from({ length: 5 }, () =>
                reservePersistentPluginAiSpend({
                    store,
                    ...identity,
                    amountUsd: 0.3,
                    limitUsd: 1,
                    now,
                })
            )
        );
        const granted = results.filter((result) => result.ok);
        expect(granted).toHaveLength(3);
        for (const result of results) {
            if (result.ok) continue;
            expect(['budget-exceeded', 'contention']).toContain(result.code);
        }

        const final = await readPersistentPluginAiBudget({
            store,
            ...identity,
            limitUsd: 1,
            now,
        });
        assert(final.ok, 'Expected to read the budget after concurrent reservations');
        expect(final.budget.reservedUsd).toBeCloseTo(0.9, 10);
        expect(final.budget.spendUsd + final.budget.reservedUsd).toBeLessThanOrEqual(1);
    });

    it('fails closed after repeated provider CAS contention', async () => {
        const store = memoryStore({ casFailures: 8 });
        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.1,
                limitUsd: 1,
            })
        ).resolves.toMatchObject({ ok: false, code: 'contention' });
    });

    it('reclaims abandoned reservations as worst-case spend', async () => {
        const store = memoryStore();
        const start = 1_700_000_000_000;
        const reservation = await reservePersistentPluginAiSpend({
            store,
            ...identity,
            amountUsd: 0.4,
            limitUsd: 1,
            now: start,
        });
        const keys = settlementKeys(reservation);
        const recovered = await readPersistentPluginAiBudget({
            store,
            ...identity,
            limitUsd: 1,
            now: start + 3 * 60 * 1000,
        });
        expect(recovered).toMatchObject({
            ok: true,
            budget: { spendUsd: 0.4, reservedUsd: 0 },
        });
        await expect(
            settlePersistentPluginAiSpend({
                store,
                ...identity,
                ...keys,
                actualSpendUsd: 0.1,
                limitUsd: 1,
                now: start + 3 * 60 * 1000,
            })
        ).resolves.toMatchObject({ ok: false, code: 'unavailable' });
    });

    it('keeps the same budget window across activation generations and changes it at rollover', async () => {
        const store = memoryStore();
        const start = 1_700_000_000_000;
        const first = await reservePersistentPluginAiSpend({
            store,
            ...identity,
            amountUsd: 0.8,
            limitUsd: 1,
            now: start,
        });
        expect(first.ok).toBe(true);
        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.3,
                limitUsd: 1,
                now: start + 1,
            })
        ).resolves.toMatchObject({ ok: false, code: 'budget-exceeded' });
        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.3,
                limitUsd: 1,
                now: start + 24 * 60 * 60 * 1000,
            })
        ).resolves.toMatchObject({ ok: true });
    });

    it('settles a reservation against its original window at rollover', async () => {
        const store = memoryStore();
        const window = 24 * 60 * 60 * 1000;
        const start = 1_700_000_000_000 - (1_700_000_000_000 % window) + window - 1_000;
        const reservation = await reservePersistentPluginAiSpend({
            store,
            ...identity,
            amountUsd: 0.2,
            limitUsd: 1,
            now: start,
        });
        await expect(
            settlePersistentPluginAiSpend({
                store,
                ...identity,
                ...settlementKeys(reservation),
                actualSpendUsd: 0.1,
                limitUsd: 1,
                now: start + 2_000,
            })
        ).resolves.toMatchObject({ ok: true, budget: { spendUsd: 0.1, reservedUsd: 0 } });
    });

    it('admits 64 reservations and refuses the 65th without corrupting the window', async () => {
        const store = memoryStore();
        const now = 1_700_000_000_000;
        // A high spend limit isolates the structural reservation ceiling.
        const limitUsd = 1_000_000;
        for (let index = 0; index < MAX_PERSISTENT_AI_RESERVATIONS; index += 1) {
            const result = await reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.01,
                limitUsd,
                now,
            });
            expect(result.ok).toBe(true);
        }
        await expect(
            reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.01,
                limitUsd,
                now,
            })
        ).resolves.toMatchObject({ ok: false, code: 'budget-exceeded' });

        // The refused 65th write left structurally valid state behind: the
        // next read succeeds instead of reporting corruption.
        const reread = await readPersistentPluginAiBudget({
            store,
            ...identity,
            limitUsd,
            now,
        });
        assert(reread.ok, 'Expected a readable budget after refusing the 65th reservation');
        expect(reread.budget.reservedUsd).toBeCloseTo(
            MAX_PERSISTENT_AI_RESERVATIONS * 0.01,
            10
        );
    });

    it('recovers expired reservations before enforcing the reservation ceiling', async () => {
        const store = memoryStore();
        const start = 1_700_000_000_000;
        const limitUsd = 1_000_000;
        for (let index = 0; index < MAX_PERSISTENT_AI_RESERVATIONS; index += 1) {
            const result = await reservePersistentPluginAiSpend({
                store,
                ...identity,
                amountUsd: 0.01,
                limitUsd,
                now: start,
            });
            expect(result.ok).toBe(true);
        }
        // After the reservation TTL the expired slots are recovered as
        // worst-case spend, so a new reservation is admitted again.
        const next = await reservePersistentPluginAiSpend({
            store,
            ...identity,
            amountUsd: 0.01,
            limitUsd,
            now: start + 3 * 60 * 1000,
        });
        assert(next.ok, 'Expected an available slot after recovery');
        expect(next.budget.spendUsd).toBeCloseTo(MAX_PERSISTENT_AI_RESERVATIONS * 0.01, 10);
        expect(next.budget.reservedUsd).toBe(0.01);
    });
});
