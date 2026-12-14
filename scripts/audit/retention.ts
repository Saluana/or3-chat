#!/usr/bin/env node
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { audit } from './retention/policy';

const usage = 'Usage: audit:retention (--input <sanitized.json> | --sqlite-snapshot <offline-copy>) --as-of <UTC ISO timestamp>';

function jsonSnapshot(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid snapshot size');
        const bytes = Buffer.alloc(stat.size);
        if (readSync(fd, bytes) !== stat.size || fstatSync(fd).ctimeMs !== stat.ctimeMs) {
            throw new Error('Incomplete snapshot');
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally {
        closeSync(fd);
    }
}

async function main() {
    const { values, tokens } = parseArgs({
        options: { input: { type: 'string' }, 'sqlite-snapshot': { type: 'string' }, 'as-of': { type: 'string' } },
        tokens: true, strict: true,
    });
    const date = values['as-of'];
    const sqlite = values['sqlite-snapshot'];
    if (!date || tokens.length !== 2 || Boolean(sqlite) === Boolean(values.input)) throw new Error('Invalid flags');
    const asOf = Date.parse(date);
    if (!Number.isFinite(asOf) || asOf < Date.UTC(2000, 0) || asOf > Date.UTC(9999, 0)
        || new Date(asOf).toISOString() !== date.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')) {
        throw new Error('Invalid clock');
    }
    if (sqlite) return (await import('./retention/inventory')).inventory(sqlite, asOf);
    return audit(jsonSnapshot(values.input!), asOf);
}

try {
    console.log(JSON.stringify(await main(), null, 2));
} catch {
    // Native SQLite, parser and filesystem errors may include paths or input.
    console.error(usage);
    console.error('Audit refused. Check the UTC date, JSON schema or standalone, checkpointed SQLite copy. Encrypted, incomplete or live databases are unsupported.');
    process.exitCode = 1;
}
