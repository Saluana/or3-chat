export function duration(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
    if (hours) return `${hours}h${minutes}m`;
    if (minutes) return `${minutes}m${seconds % 60}s`;
    return `${seconds}s`;
}
export type ChildOutcome = 'complete' | 'failed' | 'stopped' | 'unknown' | 'unavailable' | 'waiting' | 'working' | 'saving';
export function outcomeLabel(outcome: ChildOutcome, executionUncertain = false) {
    if (outcome === 'unavailable' && executionUncertain) return 'result unavailable · completion unverified';
    return ({ complete: 'completed', failed: 'could not finish', stopped: 'stopped',
        unknown: 'completion unverified', unavailable: 'result unavailable', waiting: 'waiting', working: 'working', saving: 'saving' })[outcome];
}
