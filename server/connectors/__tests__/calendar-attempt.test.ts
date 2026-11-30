import { expect, it } from 'vitest';
import type { Invitation } from '~/utils/connectors/calendar-actions';
import { calendarReceipt, claimCalendarAttempt } from '../calendar-receipt';
import type { openSettings } from '../store';

it('consumes each click once independently of other clicks on the same card', async () => {
    const rows = new Map<string, string>();
    const settings: ReturnType<typeof openSettings> = {
        async read(key, fallback) {
            const raw = rows.get(key) ?? null;
            return { raw, value: raw === null ? fallback : JSON.parse(raw) };
        },
        async write(key, previous, value) {
            if ((rows.get(key) ?? null) !== previous) throw new Error('Concurrent change');
            rows.set(key, JSON.stringify(value));
        },
    };
    const claim = (id: string) => claimCalendarAttempt(settings, 'member', 'service', 'thread', 'card', id);
    expect(await claim('first-click')).toBe(true);
    expect(await claim('competing-click')).toBe(true);
    expect(await claim('competing-click')).toBe(false);
    expect(await claim('first-click')).toBe(false);
    const invitation: Invitation = {
        target: { id: 'service', threadId: 'thread', grant: 'grant', revision: 'revision', tool: 'calendar',
            projectId: null, service: 'Calendar' },
        organizer: 'Jordan', guest: 'Morgan', destination: 'Team', text: 'Review the agenda',
        slot: { id: 'morning', timeZone: 'UTC', start: '2026-12-04T10:00:00Z', end: '2026-12-04T10:30:00Z' },
    };
    const receipt = (id: string) => calendarReceipt(settings, 'member', 'card', invitation, id);
    const waiting = await claim('waiting-click');
    expect(waiting).toBe(true);
    expect(await (await receipt('waiting-click')).find(async () => 'unknown')).toBe('not_sent');
    await expect(async () => (await receipt('waiting-click')).knownBooking(waiting)).rejects.toThrow();
    const first = await receipt('first-click');
    await first.beforeDispatch();
    await first.find(async () => 'not_sent');
    const competing = await receipt('competing-click');
    await expect(competing.knownBooking(false)).rejects.toThrow();
    const fresh = await receipt('fresh-click');
    expect(await fresh.knownBooking(await claim('fresh-click'))).toBeUndefined();
    await fresh.beforeDispatch();
    await fresh.conclude({ status: 'sent' });
    expect(await (await receipt('fresh-click')).knownBooking(false)).toEqual({ status: 'sent' });
});
