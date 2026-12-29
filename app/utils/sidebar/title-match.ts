/** Match the title users see, including the label for an unnamed row. */
export function matchesSidebarTitle(title: string | null | undefined, query: string | undefined, fallback: string) {
    return !query || (title?.trim() || fallback).normalize().toLowerCase().includes(query.trim().normalize().toLowerCase());
}
