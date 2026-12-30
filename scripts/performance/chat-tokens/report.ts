/** Summarize benchmark rows: bun report.ts results.jsonl [case|model|variant ...] */
import { readFileSync } from 'node:fs';
const [file, ...by] = process.argv.slice(2);
const rows = readFileSync(file!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const keys = by.length ? by : ['variant', 'model', 'group'];
const groups = new Map<string, any[]>();
for (const row of rows) { const id = keys.map(key => row[key]).join(' | '); groups.set(id, [...groups.get(id) ?? [], row]); }
const mean = (list: any[], read: (row: any) => number) => list.reduce((sum, row) => sum + read(row), 0) / list.length;
console.log([keys.join(' | '), 'n', 'ok%', 'err', 'usedTool%', 'rounds', 'prompt', 'output', 'reason', 'total', 'max', 'cost/1k$', 'sec'].join('\t'));
for (const [id, all] of [...groups].sort((x, y) => x[0].localeCompare(y[0]))) {
    const list = all.filter(row => !/^Error/.test(row.error ?? ''));
    if (!list.length) { console.log(id, 'all', all.length, 'failed:', all[0].error); continue; }
    const total = (row: any) => row.prompt + row.completion;
    console.log([id, list.length, Math.round(100 * mean(list, row => +row.ok)), all.length - list.length, Math.round(100 * mean(list, row => +(row.calls.length > 0))),
        mean(list, row => row.rounds).toFixed(2), Math.round(mean(list, row => row.prompt)), Math.round(mean(list, row => row.completion)),
        Math.round(mean(list, row => row.reasoning)), Math.round(mean(list, total)), Math.max(...list.map(total)),
        (1000 * mean(list, row => row.cost)).toFixed(3), (mean(list, row => row.ms) / 1000).toFixed(1)].join('\t'));
}
