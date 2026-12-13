import { expect, it } from 'vitest';
import { nextClock } from '../util';
import { MAX_SYNC_CLOCK } from '~~/shared/sync/schemas';

it('allows an exact increment after sync admission and refuses overflow', () => {
    expect(nextClock()).toBe(1);
    expect(nextClock(MAX_SYNC_CLOCK - 1)).toBe(MAX_SYNC_CLOCK);
    expect(() => nextClock(MAX_SYNC_CLOCK)).toThrow(RangeError);
    expect(() => nextClock(Number.MAX_SAFE_INTEGER)).toThrow(/clock exhausted/);
    expect(() => nextClock(Number.NaN)).toThrow(/invalid/);
});
