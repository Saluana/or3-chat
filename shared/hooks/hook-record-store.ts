import { DEFAULT_PRIORITY } from './hook-dispatch';
import { compareRecords, globToRegExp, HookIndex } from './hook-index';
import { ActivationTable } from '../plugins/activation-table';
import type { HookFn, HookKind } from './hook-engine-core';

export type HookRecordVisibility = 'legacy-visible' | 'managed';
export type HookRecordLifecycleState =
    | 'legacy-visible'
    | 'managed-hidden'
    | 'managed-current';

export interface HookRecord<F extends HookFn = HookFn> {
    readonly kind: HookKind;
    readonly name: string;
    readonly fn: F;
    readonly priority: number;
    readonly acceptedArgs?: number;
    readonly sequence: number;
    readonly owner: symbol;
    readonly pluginId?: string;
    readonly generation?: number;
    readonly visibility: HookRecordVisibility;
    readonly lifecycleState: HookRecordLifecycleState;
}

export interface LegacyHookRegistration<F extends HookFn = HookFn> {
    readonly kind: HookKind;
    readonly name: string;
    readonly fn: F;
    readonly priority?: number;
    readonly acceptedArgs?: number;
    readonly owner?: symbol;
}

export interface ManagedHookRegistration<
    F extends HookFn = HookFn,
> extends Omit<LegacyHookRegistration<F>, 'owner'> {
    readonly owner: symbol;
    readonly pluginId: string;
    readonly generation: number;
}

export type StagedHook = Omit<
    ManagedHookRegistration,
    'owner' | 'pluginId' | 'generation'
>;

export type HookStageResult =
    | { readonly ok: true; readonly count: number }
    | {
          readonly ok: false;
          readonly code:
              | 'owner-already-staged'
              | 'invalid-kind'
              | 'invalid-name'
              | 'invalid-callback';
          readonly index?: number;
      };

export interface HookDispatchPlanCacheEntry {
    readonly kind: HookKind;
    readonly name: string;
    readonly exactGeneration: number;
    readonly wildcardGeneration: number;
    readonly activationRevision: number;
    readonly callbackCount: number;
}

export interface HookRecordGenerationSnapshot {
    readonly actionWildcards: number;
    readonly filterWildcards: number;
    readonly activationRevision: number;
    readonly exact: readonly {
        readonly kind: HookKind;
        readonly name: string;
        readonly generation: number;
    }[];
}

type StoredHookRecord = Omit<HookRecord, 'lifecycleState'> & {
    readonly matcher?: RegExp;
};

class KindBuckets extends HookIndex<StoredHookRecord> {
    readonly exactGenerations = new Map<string, number>();
    wildcardGeneration = 0;
}

type CachedDispatchPlan = HookDispatchPlanCacheEntry & {
    readonly records: readonly HookRecord[];
};

const VALID_HOOK_KINDS = new Set<unknown>(['action', 'filter']);
export const HOOK_DISPATCH_PLAN_CACHE_CAPACITY = 1_024;

function insertSorted(
    records: StoredHookRecord[],
    record: StoredHookRecord,
): void {
    let low = 0;
    let high = records.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (compareRecords(records[middle]!, record) <= 0) low = middle + 1;
        else high = middle;
    }
    records.splice(low, 0, record);
}

/**
 * Owner-aware hook storage. Legacy records are immediately visible; managed
 * records become visible only while their owner is current in ActivationTable.
 */
export class HookRecordStore {
    readonly #activationTable: ActivationTable;
    readonly #buckets: Record<HookKind, KindBuckets> = {
        action: new KindBuckets(),
        filter: new KindBuckets(),
    };
    readonly #recordsByOwner = new Map<symbol, Set<StoredHookRecord>>();
    readonly #stagedOwners = new Set<symbol>();
    readonly #planCache = new Map<string, CachedDispatchPlan>();
    readonly #planCacheCapacity: number;
    readonly #unsubscribeActivation: () => void;
    #lastPlan: CachedDispatchPlan | undefined;
    #sequence = 0;

    constructor(options: {
        activationTable: ActivationTable;
        planCacheCapacity?: number;
    }) {
        this.#activationTable = options.activationTable;
        const configuredCapacity =
            options.planCacheCapacity ?? HOOK_DISPATCH_PLAN_CACHE_CAPACITY;
        const requestedCapacity = Number.isFinite(configuredCapacity)
            ? configuredCapacity
            : HOOK_DISPATCH_PLAN_CACHE_CAPACITY;
        this.#planCacheCapacity = Math.max(
            1,
            Math.min(
                HOOK_DISPATCH_PLAN_CACHE_CAPACITY,
                Math.floor(requestedCapacity),
            ),
        );
        this.#unsubscribeActivation = this.#activationTable.subscribe(() => {
            this.#planCache.clear();
            this.#lastPlan = undefined;
        });
    }

    get planCacheSize(): number {
        return this.#planCache.size;
    }

    get planCacheCapacity(): number {
        return this.#planCacheCapacity;
    }

    registerLegacy<F extends HookFn>(
        input: LegacyHookRegistration<F>,
    ): HookRecord<F> {
        const owner =
            input.owner ?? Symbol(`legacy-hook:${input.kind}:${input.name}`);
        return this.#insert({
            ...input,
            owner,
            visibility: 'legacy-visible',
        }) as HookRecord<F>;
    }

    registerManaged<F extends HookFn>(
        input: ManagedHookRegistration<F>,
    ): HookRecord<F> {
        return this.#insert({
            ...input,
            visibility: 'managed',
        }) as HookRecord<F>;
    }

    validateStage(input: {
        owner: symbol;
        values: readonly StagedHook[];
    }): HookStageResult {
        if (
            this.#stagedOwners.has(input.owner) ||
            this.#recordsByOwner.has(input.owner)
        ) {
            return { ok: false, code: 'owner-already-staged' };
        }
        for (let index = 0; index < input.values.length; index++) {
            const value = input.values[index]!;
            if (!VALID_HOOK_KINDS.has(value.kind)) {
                return { ok: false, code: 'invalid-kind', index };
            }
            if (!value.name) return { ok: false, code: 'invalid-name', index };
            if (typeof value.fn !== 'function') {
                return { ok: false, code: 'invalid-callback', index };
            }
        }
        return { ok: true, count: input.values.length };
    }

    stage(input: {
        owner: symbol;
        pluginId: string;
        generation: number;
        values: readonly StagedHook[];
    }): HookStageResult {
        const validation = this.validateStage(input);
        if (!validation.ok) return validation;
        this.#stagedOwners.add(input.owner);
        for (const value of input.values) {
            this.registerManaged({
                ...value,
                owner: input.owner,
                pluginId: input.pluginId,
                generation: input.generation,
            });
        }
        return validation;
    }

    matching(kind: HookKind, name: string): readonly HookRecord[] {
        if (this.#lastPlan?.kind === kind && this.#lastPlan.name === name) {
            return this.#lastPlan.records;
        }
        const buckets = this.#buckets[kind];
        const exactGeneration = buckets.exactGenerations.get(name) ?? 0;
        const generation = {
            kind,
            name,
            exactGeneration,
            wildcardGeneration: buckets.wildcardGeneration,
            activationRevision: this.#activationTable.revision,
        } as const;
        const cacheKey = `${kind === 'action' ? 'a' : 'f'}${name}`;
        const cached = this.#planCache.get(cacheKey);
        if (cached) {
            this.#planCache.delete(cacheKey);
            this.#planCache.set(cacheKey, cached);
            this.#lastPlan = cached;
            return cached.records;
        }

        const matches = buckets.matching(name, record => this.#isVisible(record));
        const records = Object.freeze(
            matches.map((record) => this.#publicRecord(record)),
        );
        const plan = Object.freeze({
            ...generation,
            callbackCount: matches.length,
            records,
        });
        this.#planCache.set(cacheKey, plan);
        this.#lastPlan = plan;
        while (this.#planCache.size > this.#planCacheCapacity) {
            const oldest = this.#planCache.keys().next().value;
            if (oldest === undefined) break;
            this.#planCache.delete(oldest);
        }
        return records;
    }

    removeLegacy(input: {
        kind: HookKind;
        name: string;
        fn: HookFn;
        priority?: number;
    }): number {
        const buckets = this.#buckets[input.kind];
        const removing = buckets.forRemoval(
            input.name, input.fn, input.priority,
            record => record.visibility === 'legacy-visible',
        );
        for (const record of removing) this.#removeRecord(record);
        return removing.length;
    }

    removeOwner(owner: symbol): number {
        const records = this.#recordsByOwner.get(owner);
        this.#stagedOwners.delete(owner);
        if (!records) return 0;
        const removing = Array.from(records);
        for (const record of removing) this.#removeRecord(record);
        return removing.length;
    }

    removeAllLegacy(priority?: number): number {
        const removing = Array.from(this.#recordsByOwner.values()).flatMap(
            (owned) =>
                Array.from(owned).filter(
                    (record) =>
                        record.visibility === 'legacy-visible' &&
                        (priority === undefined ||
                            record.priority === priority),
                ),
        );
        for (const record of removing) this.#removeRecord(record);
        return removing.length;
    }

    has(kind: HookKind, name?: string, fn?: HookFn): boolean | number {
        if (!name) return this.visibleCount(kind) > 0;
        return this.#buckets[kind].has(name, fn, record => this.#isVisible(record));
    }

    visibleCount(kind?: HookKind): number {
        const countBuckets = (buckets: KindBuckets) =>
            Array.from(buckets.exact.values()).reduce(
                (total, records) =>
                    total +
                    records.filter((record) => this.#isVisible(record)).length,
                0,
            ) +
            buckets.wildcards.filter((record) => this.#isVisible(record))
                .length;
        return kind
            ? countBuckets(this.#buckets[kind])
            : countBuckets(this.#buckets.action) +
                  countBuckets(this.#buckets.filter);
    }

    count(kind?: HookKind): number {
        const countBuckets = (buckets: KindBuckets) =>
            Array.from(buckets.exact.values()).reduce(
                (total, records) => total + records.length,
                0,
            ) + buckets.wildcards.length;
        return kind
            ? countBuckets(this.#buckets[kind])
            : countBuckets(this.#buckets.action) +
                  countBuckets(this.#buckets.filter);
    }

    inspect(): readonly HookRecord[] {
        const records = Array.from(this.#recordsByOwner.values()).flatMap(
            (owned) => Array.from(owned),
        );
        records.sort((left, right) => left.sequence - right.sequence);
        return Object.freeze(
            records.map((record) => this.#publicRecord(record)),
        );
    }

    inspectGenerations(): HookRecordGenerationSnapshot {
        const exact = (Object.keys(this.#buckets) as HookKind[]).flatMap(
            (kind) =>
                Array.from(
                    this.#buckets[kind].exactGenerations,
                    ([name, generation]) =>
                        Object.freeze({ kind, name, generation }),
                ),
        );
        exact.sort(
            (left, right) =>
                left.kind.localeCompare(right.kind) ||
                left.name.localeCompare(right.name),
        );
        return Object.freeze({
            actionWildcards: this.#buckets.action.wildcardGeneration,
            filterWildcards: this.#buckets.filter.wildcardGeneration,
            activationRevision: this.#activationTable.revision,
            exact: Object.freeze(exact),
        });
    }

    inspectPlanCache(): readonly HookDispatchPlanCacheEntry[] {
        return Object.freeze(
            Array.from(this.#planCache.values(), (plan) =>
                Object.freeze({
                    kind: plan.kind,
                    name: plan.name,
                    exactGeneration: plan.exactGeneration,
                    wildcardGeneration: plan.wildcardGeneration,
                    activationRevision: plan.activationRevision,
                    callbackCount: plan.callbackCount,
                }),
            ),
        );
    }

    dispose(): void {
        this.#unsubscribeActivation();
        this.#planCache.clear();
        this.#lastPlan = undefined;
    }

    #insert(input: {
        kind: HookKind;
        name: string;
        fn: HookFn;
        priority?: number;
        acceptedArgs?: number;
        owner: symbol;
        pluginId?: string;
        generation?: number;
        visibility: HookRecordVisibility;
    }): HookRecord {
        const record = Object.freeze({
            kind: input.kind,
            name: input.name,
            fn: input.fn,
            priority: input.priority ?? DEFAULT_PRIORITY,
            acceptedArgs: input.acceptedArgs,
            sequence: ++this.#sequence,
            owner: input.owner,
            pluginId: input.pluginId,
            generation: input.generation,
            visibility: input.visibility,
            matcher: input.name.includes('*')
                ? globToRegExp(input.name)
                : undefined,
        });
        const buckets = this.#buckets[input.kind];
        if (record.matcher) {
            insertSorted(buckets.wildcards, record);
            this.#bumpWildcardGeneration(input.kind);
        } else {
            const records = buckets.exact.get(input.name) ?? [];
            insertSorted(records, record);
            buckets.exact.set(input.name, records);
            this.#bumpExactGeneration(input.kind, input.name);
        }
        const owned = this.#recordsByOwner.get(input.owner) ?? new Set();
        owned.add(record);
        this.#recordsByOwner.set(input.owner, owned);
        return this.#publicRecord(record);
    }

    #removeRecord(record: StoredHookRecord): void {
        const buckets = this.#buckets[record.kind];
        const records = record.matcher
            ? buckets.wildcards
            : buckets.exact.get(record.name);
        if (records) {
            const index = records.indexOf(record);
            if (index >= 0) {
                records.splice(index, 1);
                if (record.matcher) this.#bumpWildcardGeneration(record.kind);
                else this.#bumpExactGeneration(record.kind, record.name);
            }
            if (!record.matcher && records.length === 0) {
                buckets.exact.delete(record.name);
                buckets.exactGenerations.delete(record.name);
            }
        }
        const owned = this.#recordsByOwner.get(record.owner);
        owned?.delete(record);
        if (owned?.size === 0) this.#recordsByOwner.delete(record.owner);
    }

    #bumpExactGeneration(kind: HookKind, name: string): void {
        const generations = this.#buckets[kind].exactGenerations;
        generations.set(name, (generations.get(name) ?? 0) + 1);
        this.#planCache.delete(`${kind === 'action' ? 'a' : 'f'}${name}`);
        if (this.#lastPlan?.kind === kind && this.#lastPlan.name === name) {
            this.#lastPlan = undefined;
        }
    }

    #bumpWildcardGeneration(kind: HookKind): void {
        this.#buckets[kind].wildcardGeneration += 1;
        for (const [key, plan] of this.#planCache) {
            if (plan.kind === kind) this.#planCache.delete(key);
        }
        if (this.#lastPlan?.kind === kind) this.#lastPlan = undefined;
    }

    #isVisible(record: StoredHookRecord): boolean {
        return record.visibility === 'legacy-visible'
            ? true
            : Boolean(
                  record.pluginId &&
                  this.#activationTable.isCurrent(
                      record.pluginId,
                      record.owner,
                  ),
              );
    }

    #publicRecord(record: StoredHookRecord): HookRecord {
        const { matcher: _matcher, ...snapshot } = record;
        return Object.freeze({
            ...snapshot,
            lifecycleState:
                record.visibility === 'legacy-visible'
                    ? 'legacy-visible'
                    : this.#isVisible(record)
                      ? 'managed-current'
                      : 'managed-hidden',
        });
    }
}
