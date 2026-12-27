import { describe, expect, it } from 'vitest';
import { permissionReply } from '../replies';

describe('permissionReply', () => {
    it.each(['yes', 'Yes.', 'OK', 'ok thanks', 'yes, go ahead', 'Sure, do it', 'yep!', 'y', '👍🏽', 'please do', 'run it',
        'That’s fine', 'sounds good', 'allow this once', 'approve', '/approve', 'go-ahead', 'Continue'])('allows once: %s', text => {
        expect(permissionReply(text)).toBe('allow_once');
    });
    it.each(['no', 'No thanks', 'nope', 'don’t', 'Do not run that', 'no, don’t do it', 'deny', '/deny', '👎', 'stop', 'not now'])('denies: %s', text => {
        expect(permissionReply(text)).toBe('deny');
    });
    it.each(['', 'once', 'please', 'ok?', 'yes or no?', 'yes no', 'always allow', 'yes always', '/approve abc allow-always', 'not ok',
        'yes but use the other folder', 'ok, what does it delete?', 'no problem', 'why not', 'yes\nrm -rf /', 'okra', '/yes',
        'yes '.repeat(40)])('leaves alone: %j', text => {
        expect(permissionReply(text)).toBeNull();
    });
});
