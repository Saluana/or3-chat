import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createError } from 'h3';
import { resolveAdminDataDir } from '../admin/auth/data-paths';
import type { Publication } from '../../shared/workspace-templates/schema';

export interface Snapshot extends Publication {
    creator: string;
    official: boolean;
    releases: Record<string, string>;
    services: Array<{ name: string; url: string; signIn: 'none' | 'members' }>;
}
export interface TemplateUse {
    id: string;
    user: string;
    target: string | null;
    snapshot: string;
    created: number;
    complete: number;
}
let cached: { dir: string; db: Database.Database } | undefined;
export function templateDb() {
    const dir = resolveAdminDataDir();
    if (cached?.dir === dir) return cached.db;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new Database(join(dir, 'workspace-templates.sqlite'));
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE IF NOT EXISTS templates (
            slug TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE, creator TEXT NOT NULL, snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS template_uses (
            id TEXT PRIMARY KEY, user TEXT NOT NULL, target TEXT, snapshot TEXT NOT NULL,
            created INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS template_blocks (source TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS template_claims (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS template_signups (
            subject TEXT PRIMARY KEY, use_id TEXT NOT NULL UNIQUE, creator TEXT
        );
        CREATE INDEX IF NOT EXISTS template_signups_creator ON template_signups(creator);
    `);
    cached = { db, dir };
    return db;
}
export function published(slug: string): Snapshot {
    const row = templateDb()
        .prepare(
            'SELECT snapshot FROM templates WHERE slug = ? AND source NOT IN (SELECT source FROM template_blocks)',
        )
        .get(slug) as { snapshot: string } | undefined;
    if (!row)
        throw createError({ statusCode: 404, statusMessage: 'This workspace template is unavailable.' });
    return JSON.parse(row.snapshot);
}
export function useRecord(id: string, user: string) {
    return templateDb().prepare('SELECT * FROM template_uses WHERE id = ? AND user = ?').get(id, user) as
        TemplateUse | undefined;
}

export function freezeSetup(snapshot: Snapshot): string {
    return JSON.stringify({ ...snapshot, page: { ...snapshot.page, cover: null, features: [], intro: '' } });
}

export function bindFirstTemplateWorkspace(subject: string, workspace: string) {
    if (!existsSync(join(resolveAdminDataDir(), 'workspace-templates.sqlite'))) return false;
    return (
        templateDb()
            .prepare(
                `UPDATE template_uses SET target=? WHERE target IS NULL AND id=(
        SELECT use_id FROM template_signups WHERE subject=?)`,
            )
            .run(workspace, subject).changes === 1
    );
}
