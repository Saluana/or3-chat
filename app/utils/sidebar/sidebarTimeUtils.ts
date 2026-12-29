/**
 * @module app/utils/sidebar/sidebarTimeUtils
 *
 * Purpose:
 * Utilities for time-based grouping and display in the sidebar.
 *
 * Constraints:
 * - Timestamps are in seconds since epoch.
 */

export type TimeGroup =
    | 'today'
    | 'yesterday'
    | 'earlierThisWeek'
    | 'thisMonth'
    | 'older';

/**
 * `getStartOfDay`
 *
 * Purpose:
 * Returns the start of day timestamp for the given input.
 */
export function getStartOfDay(timestamp: number): number {
    const date = new Date(timestamp * 1000);
    date.setHours(0, 0, 0, 0);
    return Math.floor(date.getTime() / 1000);
}

/**
 * `getStartOfWeek`
 *
 * Purpose:
 * Returns the start of week timestamp (Sunday-based).
 */
export function getStartOfWeek(timestamp: number): number {
    const date = new Date(timestamp * 1000);
    const day = date.getDay();
    const diff = date.getDate() - day;
    const sunday = new Date(date.setDate(diff));
    sunday.setHours(0, 0, 0, 0);
    return Math.floor(sunday.getTime() / 1000);
}

/**
 * `getStartOfMonth`
 *
 * Purpose:
 * Returns the start of month timestamp for the given input.
 */
export function getStartOfMonth(timestamp: number): number {
    const date = new Date(timestamp * 1000);
    date.setDate(1);
    date.setHours(0, 0, 0, 0);
    return Math.floor(date.getTime() / 1000);
}

/**
 * `computeTimeGroup`
 *
 * Purpose:
 * Classifies a timestamp into a sidebar grouping bucket.
 */
export function computeTimeGroup(timestamp: number): TimeGroup {
    const now = Date.now() / 1000;
    const todayStart = getStartOfDay(now);
    // Local days can be shorter or longer than 24 hours.
    const yesterdayStart = getStartOfDay(todayStart - 1);
    const weekStart = getStartOfWeek(now);
    const monthStart = getStartOfMonth(now);

    if (timestamp >= todayStart) return 'today';
    if (timestamp >= yesterdayStart) return 'yesterday';
    if (timestamp >= weekStart) return 'earlierThisWeek';
    if (timestamp >= monthStart) return 'thisMonth';
    return 'older';
}

/**
 * `getTimeGroupLabel`
 *
 * Purpose:
 * Returns a human-readable label for a time group.
 */
export function getTimeGroupLabel(group: TimeGroup): string {
    switch (group) {
        case 'today':
            return 'Today';
        case 'yesterday':
            return 'Yesterday';
        case 'earlierThisWeek':
            return 'This week';
        case 'thisMonth':
            return 'This month';
        case 'older':
            return 'Older';
    }
}

/** Reuse within one row build only. The next build picks up local zone and locale changes. */
export function createTimeDisplayFormatter() {
    let time: Intl.DateTimeFormat | undefined;
    let weekday: Intl.DateTimeFormat | undefined;
    let monthDay: Intl.DateTimeFormat | undefined;

    return (timestamp: number, group: TimeGroup): string => {
        const date = new Date(timestamp * 1000);
        // Intl.format throws for invalid dates, unlike Date's locale methods.
        if (Number.isNaN(date.getTime())) return date.toString();

        switch (group) {
            case 'today':
            case 'yesterday':
                time ??= new Intl.DateTimeFormat([], {
                    hour: 'numeric',
                    minute: '2-digit',
                });
                return time.format(date);
            case 'earlierThisWeek':
                weekday ??= new Intl.DateTimeFormat([], { weekday: 'long' });
                return weekday.format(date);
            case 'thisMonth':
            case 'older':
                monthDay ??= new Intl.DateTimeFormat([], {
                    month: 'short',
                    day: 'numeric',
                });
                return monthDay.format(date);
        }
    };
}

export function formatTimeDisplay(timestamp: number, group: TimeGroup): string {
    return createTimeDisplayFormatter()(timestamp, group);
}
