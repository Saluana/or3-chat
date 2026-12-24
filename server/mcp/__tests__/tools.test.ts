import { expect, it } from 'vitest';
import { inboxScopes, uniqueTools, readInput, replyInput } from '../tools';
it('rejects duplicates, partial scopes and caller identity', () => {
    expect(() => uniqueTools(['read', 'read'])).toThrow();
    expect(inboxScopes.safeParse(['inbox.read']).success).toBe(false);
    expect(readInput.safeParse({ owner: 'other' }).success).toBe(false);
    expect(replyInput.safeParse({ requestId: crypto.randomUUID(), text: 'test', grant: 'other' }).success).toBe(false);
});
