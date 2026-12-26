export function validTimerMinutes(value: string) {
    const duration = Number(value);
    return duration >= 1 && duration <= 1440;
}
