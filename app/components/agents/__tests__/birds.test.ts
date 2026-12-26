import { describe, expect, it } from 'vitest';
import { baseBird, displayedBird, findBird } from '../birds';

describe('a visit to Change bird', () => {
    it('preserves existing identities and does not construct asset paths from wire data', () => {
        expect(['codex', 'openclaw', 'simulated', 'hermes', 'unknown'].map(baseBird))
            .toEqual(['gpt', 'berry', 'sprout', 'barry', 'barry']);
        expect(findBird('../untrusted')).toBeUndefined();
        expect(findBird('__proto__')).toBeUndefined();
    });

    it('uses the saved identity without constructing any paths from generated ids', () => {
        const bird = displayedBird('custom-1abcd');
        expect(bird?.name).toBe('Poppy');
        expect(bird?.poses).toBe('');
        expect(bird?.portrait).toBe('');
    });
});
