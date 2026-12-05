import { mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createError, type H3Event } from 'h3';
import { resolveAdminDataDir } from '../admin/auth/data-paths';
import { getWorkspaceAccessStore } from '../admin/stores/registry';
import type { PageSection, Publication } from '../../shared/workspace-templates/schema';

export interface Snapshot extends Publication {
    creator: string;
    official: boolean;
    releases: Record<string, string>;
    pluginNames?: Record<string, string>;
    services: Array<{ name: string; url: string; signIn: 'none' | 'members' }>;
}
export interface TemplateUse {
    id: string;
    user: string;
    target: string | null;
    snapshot: Snapshot;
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
        CREATE INDEX IF NOT EXISTS template_uses_completed_source
            ON template_uses(json_extract(snapshot, '$.workspaceId')) WHERE complete = 1;
        CREATE TABLE IF NOT EXISTS template_blocks (source TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS template_claims (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS template_signups (
            subject TEXT PRIMARY KEY, use_id TEXT NOT NULL UNIQUE, creator TEXT
        );
        CREATE INDEX IF NOT EXISTS template_signups_creator ON template_signups(creator);
        CREATE TABLE IF NOT EXISTS template_unpublished (source TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS template_stats (
            source TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0
        );
    `);
    cached = { db, dir };
    return db;
}

export function templateLinkSuffix(workspace: string, official: boolean) {
    return official ? '' : '-' + createHash('sha256').update(workspace).digest('hex').slice(0, 8);
}

export function templateRevision(snapshot: string, live: boolean) {
    return createHash('sha256').update(live ? 'live:' : 'unpublished:').update(snapshot).digest('hex');
}

export function templatePublication(db: Database.Database, workspace: string) {
    const row = db.prepare(`SELECT slug, snapshot, json_extract(snapshot, '$.official') AS official,
        source NOT IN (SELECT source FROM template_unpublished) AS live FROM templates WHERE source=?`)
        .get(workspace) as { slug: string; snapshot: string; official: number; live: number } | undefined;
    return row && { ...row, revision: templateRevision(row.snapshot, !!row.live) };
}

export function readTemplateSnapshot(value: string): Snapshot {
    type Features = Extract<PageSection, { type: 'features' }>['items'];
    // Snapshots saved before page sections existed carry `features` instead.
    type Legacy = Omit<Snapshot['page'], 'sections'> & { sections?: PageSection[]; features?: Features };
    const snapshot = JSON.parse(value) as Omit<Snapshot, 'page'> & { page: Legacy };
    const { features, sections, ...page } = snapshot.page;
    return {
        ...snapshot,
        page: {
            ...page,
            sections: sections ?? (features?.length
                ? [{ id: 'features', type: 'features', heading: 'What’s included', items: features }]
                : []),
        },
    };
}

export async function published(event: H3Event, slug: string): Promise<Snapshot> {
    const row = templateDb()
        .prepare(
            `SELECT snapshot FROM templates WHERE slug = ?
             AND source NOT IN (SELECT source FROM template_blocks)
             AND source NOT IN (SELECT source FROM template_unpublished)`,
        )
        .get(slug) as { snapshot: string } | undefined;
    if (row) {
        const snapshot = readTemplateSnapshot(row.snapshot);
        const source = await getWorkspaceAccessStore(event).getWorkspace({ workspaceId: snapshot.workspaceId });
        if (source && !source.deleted) return snapshot;
    }
    throw createError({ statusCode: 404, statusMessage: 'Ask the person who shared this template for a current link.' });
}
/** Counts page views and "Use this workspace" clicks per source workspace, so renaming the link keeps them. */
export function countTemplate(source: string, field: 'views' | 'starts') {
    templateDb()
        .prepare(
            `INSERT INTO template_stats (source, ${field}) VALUES (?, 1)
             ON CONFLICT(source) DO UPDATE SET ${field} = ${field} + 1`,
        )
        .run(source);
}
export function templateStats(source: string) {
    const db = templateDb();
    const counts = db.prepare('SELECT views, starts FROM template_stats WHERE source=?').get(source) as
        | { views: number; starts: number }
        | undefined;
    const uses = db
        .prepare(
            `SELECT count(*) AS created, count(s.subject) AS signups FROM template_uses u
             LEFT JOIN template_signups s ON s.use_id = u.id
             WHERE u.complete = 1 AND json_extract(u.snapshot, '$.workspaceId') = ?`,
        )
        .get(source) as { created: number; signups: number };
    return { views: counts?.views ?? 0, starts: counts?.starts ?? 0, ...uses };
}
export function useRecord(id: string, user: string) {
    const row = templateDb().prepare('SELECT * FROM template_uses WHERE id = ? AND user = ?').get(id, user) as
        (Omit<TemplateUse, 'snapshot'> & { snapshot: string }) | undefined;
    return row && { ...row, snapshot: readTemplateSnapshot(row.snapshot) };
}

export function freezeSetup(snapshot: Snapshot): string {
    return JSON.stringify({ ...snapshot, page: { ...snapshot.page, cover: null, icon: undefined, sections: [], secondary: undefined, intro: '', introFormatting: undefined } });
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
