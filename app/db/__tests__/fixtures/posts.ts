import type { DocumentRow } from '../../documents';
import type { PromptRow } from '../../prompts';

// Deliberately omit transaction so the hook suites exercise the fallback writer.
type Row = DocumentRow | PromptRow;
const rows = new Map<string, Row>();
export const posts = {
    rows,
    async put(row: Row) {
        rows.set(row.id, JSON.parse(JSON.stringify(row)));
        return row.id;
    },
    async get(id: string): Promise<Row | undefined> {
        const row = rows.get(id);
        return row && JSON.parse(JSON.stringify(row));
    },
    async delete(id: string) {
        rows.delete(id);
    },
};

export const db = { posts, isOpen: () => true };
export const getDb = () => db;
export const workspace = { generation: 0 };
export const getWorkspaceGeneration = () => workspace.generation;
