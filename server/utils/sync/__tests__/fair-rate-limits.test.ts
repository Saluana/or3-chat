import { describe, expect, it } from 'vitest';
import { createFairSyncLimiter } from '../fair-rate-limits';

const installation = (n: number) => n.toString(16).padStart(8, '0');

describe('fair sync budgets', () => {
    it('limits the busy installation while leaving other installations and accounts room', () => {
        let now = 1_000;
        const consume = createFairSyncLimiter(() => now);
        for (let i = 0; i < 45; i++) expect(consume('actor', 'pull', installation(1)).allowed).toBe(true);
        expect(consume('actor', 'pull', installation(1))).toMatchObject({ allowed: false, retryAfterMs: 60_000 });
        for (let device = 2; device <= 4; device++) {
            for (let i = 0; i < 45; i++) expect(consume('actor', 'pull', installation(device)).allowed).toBe(true);
        }
        expect(consume('actor', 'pull', installation(5)).allowed).toBe(false);
        expect(consume('other', 'pull', installation(1)).allowed).toBe(true);
        expect(consume('actor', 'cursor', installation(1)).allowed).toBe(true);
        now += 60_000;
        expect(consume('actor', 'pull', installation(5)).allowed).toBe(true);
    });

    it('enforces a 72 receipt account ceiling across 20 receipt installations', () => {
        const consume = createFairSyncLimiter(() => 0);
        for (let i = 0; i < 72; i++) expect(consume('actor', 'cursor', installation(Math.floor(i / 20))).allowed).toBe(true);
        expect(consume('actor', 'cursor', installation(4)).allowed).toBe(false);
    });

    it('keeps legacy ceilings without granting a new lane to malformed IDs', () => {
        const consume = createFairSyncLimiter(() => 1_000);
        for (let i = 0; i < 120; i++) expect(consume('actor', 'pull', undefined).allowed).toBe(true);
        expect(consume('actor', 'pull', 'not an installation').allowed).toBe(false);
        expect(consume('actor', 'pull', installation(1)).allowed).toBe(true);
    });

    it('does not evict live lanes or accounts when bounded storage fills', () => {
        let now = 0;
        const consume = createFairSyncLimiter(() => now, 1, 2);
        expect(consume('actor', 'pull', installation(1)).allowed).toBe(true);
        expect(consume('actor', 'pull', installation(2)).allowed).toBe(true);
        expect(consume('actor', 'pull', installation(3)).allowed).toBe(false);
        expect(consume('overflow', 'pull', installation(1)).allowed).toBe(false);
        expect(consume('actor', 'pull', installation(2)).allowed).toBe(true);
        now += 60_000;
        expect(consume('overflow', 'pull', installation(1)).allowed).toBe(true);
    });
});
