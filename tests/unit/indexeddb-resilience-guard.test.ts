import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

// WebKit failed Dexie key-cursor reads (keys, primaryKeys, uniqueKeys, eachKey)
// and liveQuery error handlers swallowed the failure, hiding saved chats.
// Every key-cursor read must handle its own failure, and every live query
// subscriber must handle errors: no missing handler, and no empty one without
// a comment saying why.

const ROOT = process.cwd();
const APP_ROOT = join(ROOT, 'app');

// Dexie-only names. Arrays, Maps and Sets have none of these.
const KEY_CURSOR_METHODS = new Set(['primaryKeys', 'uniqueKeys', 'eachKey', 'eachPrimaryKey', 'eachUniqueKey']);
// `.keys()` is a Dexie read only when its receiver is a Dexie query chain
// (Map, Set, Array, Headers and Object keys never pass through these) or
// when the result is awaited (iterator keys are synchronous).
const DEXIE_QUERY_METHODS = new Set([
    'where', 'orderBy', 'toCollection', 'between', 'equals', 'equalsIgnoreCase', 'anyOf', 'anyOfIgnoreCase',
    'noneOf', 'notEqual', 'startsWith', 'startsWithIgnoreCase', 'startsWithAnyOf', 'startsWithAnyOfIgnoreCase',
    'above', 'aboveOrEqual', 'below', 'belowOrEqual', 'inAnyRange',
]);
const LIVE_QUERY_FACTORIES = new Set(['liveQuery', 'retryLiveQuery']);
// Explicit, reviewed exceptions name a reason on the call line or the line above.
const ANNOTATION = /indexeddb-resilience:\s*\S/;

/**
 * Reviewed key-cursor reads that are not locally protected. Each one rejects
 * into a caller that reports the failure; none feeds a list that silently
 * empties. Counts are exact so a new unprotected read still fails this guard.
 */
const ALLOWED_UNPROTECTED_KEY_CURSORS: Record<string, { count: number; reason: string }> = {
    'app/core/sync/snapshot-applier.ts': {
        count: 1,
        reason: 'Snapshot resume verification inside a rw transaction; a failure aborts the apply and sync retries.',
    },
    'app/utils/workspace-backup-stream.ts': {
        count: 2,
        reason: 'Backup export; a failure rejects the export and the user sees the backup error.',
    },
    'app/utils/projects/tool-sources.ts': {
        count: 1,
        reason: 'Project tool sources; a failure rejects the tool call and is reported to the model.',
    },
};

interface Finding {
    line: number;
    rule: 'key-cursor' | 'silent-live-query' | 'unhandled-live-query';
    text: string;
}

type FunctionLike = ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration | ts.FunctionDeclaration;

function collectSourceFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === '__tests__') continue;
            files.push(...collectSourceFiles(full));
            continue;
        }
        if (!entry.isFile() || /\.(test|spec)\.ts$/.test(entry.name)) continue;
        if (full.endsWith('.ts') || full.endsWith('.vue')) files.push(full);
    }
    return files;
}

/** Script blocks of a .vue file, each with the line it starts on. */
function scriptBlocks(file: string, content: string): Array<{ code: string; lineOffset: number }> {
    if (!file.endsWith('.vue')) return [{ code: content, lineOffset: 0 }];
    const blocks: Array<{ code: string; lineOffset: number }> = [];
    for (const match of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
        const start = match.index! + match[0].indexOf('>') + 1;
        blocks.push({ code: match[1]!, lineOffset: content.slice(0, start).split('\n').length - 1 });
    }
    return blocks;
}

function calleeName(call: ts.CallExpression): string | undefined {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) return callee.text;
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    return undefined;
}

function isFunctionLike(node: ts.Node): node is FunctionLike {
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node);
}

function unwrap(node: ts.Node): ts.Node {
    let current = node.parent;
    while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
        ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current))) current = current.parent;
    return current;
}

function isDexieKeysCall(call: ts.CallExpression): boolean {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'keys' || call.arguments.length > 1) return false;
    if (ts.isAwaitExpression(unwrap(call))) return true;
    for (let receiver: ts.Expression = callee.expression; ;) {
        if (ts.isCallExpression(receiver)) {
            const name = calleeName(receiver);
            if (name && DEXIE_QUERY_METHODS.has(name)) return true;
            if (!ts.isPropertyAccessExpression(receiver.expression)) return false;
            receiver = receiver.expression.expression;
        } else if (ts.isPropertyAccessExpression(receiver) || ts.isParenthesizedExpression(receiver) ||
            ts.isAsExpression(receiver) || ts.isNonNullExpression(receiver)) {
            receiver = receiver.expression;
        } else {
            return false;
        }
    }
}

// Clearing the UI on error is indistinguishable from a successful empty read.
function discardsResult(node: ts.Node): boolean {
    if (ts.isBlock(node)) return node.statements.every(discardsResult);
    if (ts.isReturnStatement(node)) return !node.expression || discardsResult(node.expression);
    if (ts.isExpressionStatement(node)) return discardsResult(node.expression);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return discardsResult(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        return discardsResult(node.right);
    if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        return name === 'clear' || (name === 'set' && node.arguments.length === 1 && discardsResult(node.arguments[0]!));
    }
    return node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined') ||
        ts.isVoidExpression(node) || (ts.isObjectLiteralExpression(node) && !node.properties.length) ||
        (ts.isArrayLiteralExpression(node) && !node.elements.length);
}

function isSilentHandler(handler: ts.Node, source: ts.SourceFile): boolean {
    if (ts.isIdentifier(handler)) return /^(noop|nop|ignore)$/i.test(handler.text);
    if (!isFunctionLike(handler) || !handler.body) return false;
    return discardsResult(handler.body) && !ANNOTATION.test(handler.body.getText(source));
}

function stripExpression(node: ts.Expression): ts.Expression {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
        ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
}

/** The initializer or declaration that a local name refers to, if it is declared in this source. */
function localDeclaration(name: string, source: ts.SourceFile): ts.Node | undefined {
    let found: ts.Node | undefined;
    const visit = (node: ts.Node) => {
        if (found) return;
        if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
        else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
            found = stripExpression(node.initializer);
        } else ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
}

/**
 * The handler that receives errors from `observable.subscribe(...)`: its node,
 * `null` when the subscriber has none, or `undefined` when the observer is
 * built where this scan cannot read it.
 */
function errorHandler(subscribe: ts.CallExpression, source: ts.SourceFile): ts.Node | null | undefined {
    const [first, second] = subscribe.arguments;
    if (!first) return null;
    let observer: ts.Node = stripExpression(first);
    // `.subscribe(name)`: read a local function or observer object by name.
    if (ts.isIdentifier(observer) && !second) observer = localDeclaration(observer.text, source) ?? observer;
    if (ts.isObjectLiteralExpression(observer)) {
        for (const property of observer.properties) {
            if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ||
                property.name.text !== 'error') continue;
            if (ts.isPropertyAssignment(property)) return property.initializer;
            if (ts.isMethodDeclaration(property)) return property;
            if (ts.isShorthandPropertyAssignment(property)) return property.name;
        }
        return observer.properties.some(ts.isSpreadAssignment) ? undefined : null;
    }
    if (second) return second;
    // A lone callback is `next`; its errors have nowhere to go.
    return isFunctionLike(observer) ? null : undefined;
}

/** `.subscribe(...)` calls on a live query: chained, or through a local variable. */
function subscriptions(factory: ts.CallExpression, source: ts.SourceFile): ts.CallExpression[] {
    const parent = unwrap(factory);
    if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'subscribe' && ts.isCallExpression(parent.parent)) {
        return [parent.parent];
    }
    if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return [];
    const name = parent.name.text;
    const found: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'subscribe' && ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === name) found.push(node);
        ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
}

function isProtected(call: ts.CallExpression, source: ts.SourceFile, lines: string[], line: number): boolean {
    if (ANNOTATION.test(lines[line] ?? '') || ANNOTATION.test(lines[line - 1] ?? '')) return true;
    // A `.catch()` chained onto the read itself.
    for (let node: ts.Node = call; ;) {
        const parent = unwrap(node);
        if (!ts.isPropertyAccessExpression(parent) || !['then', 'catch', 'finally'].includes(parent.name.text) ||
            !ts.isCallExpression(parent.parent)) break;
        if (parent.name.text === 'catch') {
            const handler = parent.parent.arguments[0];
            if (handler && !isSilentHandler(handler, source)) return true;
        }
        node = parent.parent;
    }
    for (let child: ts.Node = call, node = call.parent; node; child = node, node = node.parent) {
        if (ts.isTryStatement(node) && child === node.tryBlock && node.catchClause && !discardsResult(node.catchClause.block)) return true;
        if (!isFunctionLike(child) || !ts.isCallExpression(node) || !node.arguments.includes(child as ts.Expression)) continue;
        const name = calleeName(node);
        // A live query whose subscribers replace the result on failure.
        if (name && LIVE_QUERY_FACTORIES.has(name) && node.arguments[0] === child) {
            const subscribed = subscriptions(node, source);
            if (subscribed.length && subscribed.every(subscribe => {
                const handler = errorHandler(subscribe, source);
                return handler && !isSilentHandler(handler, source);
            })) return true;
        }
    }
    return false;
}

function scanSource(code: string, fileName = 'source.ts', lineOffset = 0): Finding[] {
    const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const lines = code.split('\n');
    const findings: Finding[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
            const name = calleeName(node);
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
            const isKeyCursor = ts.isPropertyAccessExpression(node.expression) &&
                (KEY_CURSOR_METHODS.has(name!) || isDexieKeysCall(node));
            if (isKeyCursor && !isProtected(node, source, lines, line)) {
                findings.push({ line: line + lineOffset + 1, rule: 'key-cursor', text: `.${name}()` });
            }
            if (name && LIVE_QUERY_FACTORIES.has(name) && ts.isIdentifier(node.expression)) {
                for (const subscribe of subscriptions(node, source)) {
                    const handler = errorHandler(subscribe, source);
                    if (handler === null) {
                        const at = source.getLineAndCharacterOfPosition((subscribe.expression as ts.PropertyAccessExpression).name.getStart(source)).line;
                        findings.push({ line: at + lineOffset + 1, rule: 'unhandled-live-query', text: '.subscribe() without an error handler' });
                    } else if (handler && isSilentHandler(handler, source)) {
                        const at = source.getLineAndCharacterOfPosition(handler.getStart(source)).line;
                        findings.push({ line: at + lineOffset + 1, rule: 'silent-live-query', text: handler.getText(source).replace(/\s+/g, ' ') });
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return findings;
}

function scanRepository() {
    const keyCursors = new Map<string, Finding[]>();
    const unhandled: string[] = [];
    for (const file of collectSourceFiles(APP_ROOT)) {
        const rel = relative(ROOT, file).replaceAll('\\', '/');
        const content = readFileSync(file, 'utf8');
        if (!/keys|eachKey|liveQuery/i.test(content)) continue;
        for (const block of scriptBlocks(file, content)) {
            for (const finding of scanSource(block.code, file, block.lineOffset)) {
                if (finding.rule === 'key-cursor') {
                    keyCursors.set(rel, [...keyCursors.get(rel) ?? [], finding]);
                } else {
                    unhandled.push(`${rel}:${finding.line} ${finding.rule} ${finding.text}`);
                }
            }
        }
    }
    return { keyCursors, unhandled };
}

describe('indexeddb resilience guard', () => {
    it('recognizes Dexie key-cursor reads without matching Map, Set, Array or Object keys', () => {
        const findings = scanSource(`
            const map = new Map(); const set = new Set(); const list = [1];
            for (const key of map.keys()) use(key);
            Object.keys(row); [...set.keys()]; list.keys(); cache.keys().next();
            options.keys().filter(Boolean); headers.keys(); params.keys();
            workspaceDbCache.keys(); list.slice().reverse().keys();
            async function read(db) {
                await db.items.orderBy('created').reverse().keys();
                await db.items.where('state').equals('a').primaryKeys();
                await db.items.where('parent').anyOf(ids).uniqueKeys();
                await db.items.toCollection().eachKey(key => use(key));
                await collection.keys();
                await (db.items.where('a').between(1, 2).keys() as unknown as string[]);
            }
        `);
        expect(findings.map(finding => `${finding.line} ${finding.text}`)).toEqual([
            '8 .keys()', '9 .primaryKeys()', '10 .uniqueKeys()', '11 .eachKey()', '12 .keys()', '13 .keys()',
        ]);
    });

    it('accepts key-cursor reads that handle their own failure', () => {
        expect(scanSource(`
            async function a(db) { try { return await db.t.where('x').equals(1).primaryKeys(); } catch { return scan(); } }
            async function b(db) { try { await db.transaction('r', db.t, async () => db.t.orderBy('x').keys()); } catch { report(); } }
            const c = db.t.where('x').equals(1).primaryKeys().catch(() => scan());
            const d = db.t.where('x').equals(1).uniqueKeys().then(ids => ids).catch(() => scan());
            liveQuery(() => db.t.where('x').equals(1).primaryKeys()).subscribe({ next: set, error: () => { report(); } });
            const live = liveQuery(() => db.t.orderBy('x').keys());
            live.subscribe(set, () => retry());
            // indexeddb-resilience: the caller reports this failure.
            const f = db.t.where('x').equals(1).primaryKeys();
        `)).toEqual([]);
        expect(scanSource(`
            liveQuery(() => db.t.where('x').equals(1).primaryKeys()).subscribe({ next: set });
            liveQuery(() => db.t.where('x').equals(1).primaryKeys()).subscribe({ next: set, error() { /* Ignore. */ } });
            async function g(db) { try { /* nothing */ } finally { await db.t.orderBy('x').keys(); } }
        `).filter(finding => finding.rule === 'key-cursor').map(finding => finding.text))
            .toEqual(['.primaryKeys()', '.primaryKeys()', '.keys()']);
    });

    it('rejects cleanup, empty fallback values and misleading helper names', () => {
        expect(scanSource(`
            async function read(db) {
                try { await db.t.orderBy('x').keys(); } finally { cleanup(); }
                try { await db.t.orderBy('x').keys(); } catch { return []; }
                try { await db.t.orderBy('x').keys(); } catch {}
                await db.t.orderBy('x').keys().catch(() => []);
                await readKeysWithFallback(() => db.t.orderBy('x').keys());
            }
            liveQuery(read).subscribe(set, () => { rows.value = []; });
            liveQuery(read).subscribe(set, () => clear());
        `)).toHaveLength(7);
    });

    it('recognizes live query error handlers that discard failures silently', () => {
        const findings = scanSource(`
            liveQuery(read).subscribe({ next: set, error: () => {} });
            liveQuery(read).subscribe({ next: set, error() {} });
            liveQuery(read).subscribe(set, () => undefined);
            retryLiveQuery(read, db, current).subscribe({ next: set, error: noop });
            const observable = liveQuery(read);
            observable.subscribe({ next: set, error: function () {} });
            liveQuery(read).subscribe({ next: set, error() { /* indexeddb-resilience: Missing highlights must not hide the list. */ } });
            liveQuery(read).subscribe({ next: set, error: () => { set([]); } });
            liveQuery(read).subscribe({ next: set, error: reportLoadError });
            other(read).subscribe({ next: set, error: () => {} });
        `);
        expect(findings.map(finding => `${finding.line} ${finding.rule}`)).toEqual([
            '2 silent-live-query', '3 silent-live-query', '4 silent-live-query', '5 silent-live-query', '7 silent-live-query', '9 silent-live-query',
        ]);
    });

    it('recognizes live query subscribers with no error handler at all', () => {
        const findings = scanSource(`
            liveQuery(read).subscribe(value => set(value));
            liveQuery(read).subscribe({ next: set });
            retryLiveQuery(read, current).subscribe({ next(value) { set(value); } });
            liveQuery(read).subscribe();
            function onRows(rows) { set(rows); }
            liveQuery(read).subscribe(onRows);
            const observer = { next: set };
            liveQuery(read).subscribe(observer);
            const watch = liveQuery(read);
            watch.subscribe(function (value) { set(value); });
            liveQuery(read).subscribe(set);
            liveQuery(read).subscribe(external.observer);
            liveQuery(read).subscribe({ ...base, next: set });
            const handled = { next: set, 'error': report };
            liveQuery(read).subscribe(handled);
            liveQuery(read).subscribe(value => set(value), report);
            liveQuery(read).subscribe({ next: set, error: report });
        `);
        expect(findings.map(finding => `${finding.line} ${finding.rule}`)).toEqual([
            '2 unhandled-live-query', '3 unhandled-live-query', '4 unhandled-live-query', '5 unhandled-live-query',
            '7 unhandled-live-query', '9 unhandled-live-query', '11 unhandled-live-query',
        ]);
    });

    it('finds script blocks of single-file components on their real lines', () => {
        const blocks = scriptBlocks('A.vue', '<template>\n<div />\n</template>\n<script setup lang="ts">\nconst a = 1;\n</script>\n');
        expect(blocks).toHaveLength(1);
        expect(scanSource('\nawait db.t.orderBy("x").keys();', 'A.vue', blocks[0]!.lineOffset)[0]!.line).toBe(5);
    });

    it('keeps every Dexie key-cursor read in app protected against WebKit read failures', () => {
        const { keyCursors } = scanRepository();
        const offenders: string[] = [];
        for (const [file, findings] of keyCursors) {
            const allowed = ALLOWED_UNPROTECTED_KEY_CURSORS[file]?.count ?? 0;
            if (findings.length !== allowed) {
                offenders.push(...findings.map(finding => `${file}:${finding.line} ${finding.text} (${findings.length}/${allowed} allowed)`));
            }
        }
        for (const [file, { count }] of Object.entries(ALLOWED_UNPROTECTED_KEY_CURSORS)) {
            if (!keyCursors.has(file)) offenders.push(`${file}: stale allowance for ${count} read(s); remove it`);
        }
        expect(offenders).toEqual([]);
    });

    it('never lets a live query drop a storage error, unhandled or silently', () => {
        expect(scanRepository().unhandled).toEqual([]);
    });
});
