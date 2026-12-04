/** One row of the plugin library browser. */
export interface PluginLibraryItem {
    id: string;
    label: string;
    description?: string;
    /** A plugin library category, or one of the browser's extra categories. Absent means Other. */
    category?: string;
    /** Lower ranks sort first; rows of one rank are alphabetical. */
    rank?: number;
    /** More text search matches, such as the names of a plugin's tools. */
    keywords?: string;
}
