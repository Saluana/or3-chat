import { expect, it } from 'vitest';
import { videoProof, verifyVideoProof } from '../or-media-receipt';

it('checks job ownership even with a shared site key', () => {
    const expires = Date.now() + 60000;
    const poll = 'https://openrouter.ai/api/v1/videos/job';
    const receipt = { poll, expires, proof: videoProof('key', 'alice', 'ws', poll, expires) };
    expect(verifyVideoProof('key', 'alice', 'ws', receipt)).toBe(true);
    expect(verifyVideoProof('key', 'bob', 'ws', receipt)).toBe(false);
    expect(verifyVideoProof('key', 'alice', 'other', receipt)).toBe(false);
    expect(verifyVideoProof('new-key', 'alice', 'ws', receipt)).toBe(false);
    expect(verifyVideoProof('key', 'alice', 'ws', { ...receipt, poll: poll + '2' })).toBe(false);
    expect(verifyVideoProof('key', 'alice', 'ws', { ...receipt, proof: 'x' })).toBe(false);
    expect(verifyVideoProof('key', 'alice', 'ws', { poll, expires: 1, proof: videoProof('key', 'alice', 'ws', poll, 1) })).toBe(false);
});
