import { describe, expect, it } from 'vitest';
import { supportExpiryError } from '../../../shared/admin/support-expiry';

const day = 86_400_000;
const now = Date.UTC(2026, 11, 13, 23, 25);

describe('customer support end times', () => {
    it('explains the default week advanced by one year and accepts one year from now', () => {
        expect(supportExpiryError('grant', now + 372 * day, now)).toContain('366 days');
        expect(supportExpiryError('grant', now + 365 * day, now)).toBeUndefined();
    });
    it.each(['grant', 'storage_bonus', 'pause_account', 'pause_uploads', 'pause_jobs', 'extend_trial'])('checks the exact boundary for %s', kind => {
        const days = kind === 'extend_trial' ? 90 : 366;
        expect(supportExpiryError(kind, now + days * day, now)).toBeUndefined();
        expect(supportExpiryError(kind, now + days * day + 1, now)).toContain(`${days} days`);
    });
    it.each([NaN, now, now - 1])('requires a valid future date', time => {
        expect(supportExpiryError('grant', time, now)).toContain('future');
    });
});
