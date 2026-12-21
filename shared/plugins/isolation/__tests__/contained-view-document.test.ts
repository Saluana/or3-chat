import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONTAINED_VIEW_DOCUMENT, CONTAINED_VIEW_SCRIPT_HASH } from '../contained-view-document';
import { containedViewCsp } from '../contained-view-policy';

describe('contained view document', () => {
    // The relay embeds the shared wire guard. A stale hash makes the browser
    // block the relay, so every sandboxed plugin card fails to start.
    it('authorises exactly the script it serves', () => {
        const scripts = [...CONTAINED_VIEW_DOCUMENT.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        expect(scripts).toHaveLength(1);
        const hash = `sha256-${createHash('sha256').update(scripts[0]![1]!).digest('base64')}`;
        expect(hash).toBe(CONTAINED_VIEW_SCRIPT_HASH);
        expect(containedViewCsp()).toContain(`script-src '${hash}' blob:;`);
    });
});
