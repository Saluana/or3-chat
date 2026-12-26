/** Shared by the dashboard and billing API. Limits are rolling 24-hour days. */
export function supportExpiryDays(kind: string) {
    return kind === 'extend_trial' ? 90 : 366;
}

export function supportExpiryError(kind: string, expiresAt: number, now: number): string | undefined {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
        return 'Choose a future date and time.';
    }
    const days = supportExpiryDays(kind);
    if (expiresAt > now + days * 86_400_000) {
        return `Choose an end date within the next ${days} days.`;
    }
}
