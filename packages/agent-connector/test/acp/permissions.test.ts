import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    decisionOutcome,
    describePermission,
    mergeToolCall,
    refusalOutcome,
} from '../../src/adapters/acp/permissions.ts';
import type { AcpToolCall } from '../../src/adapters/acp/permissions.ts';
import { createRedactor } from '../../src/adapters/acp/redact.ts';

const allowOnly = [
    { optionId: 'a', kind: 'allow_once', name: 'Yes' },
    { optionId: 'b', kind: 'allow_once', name: 'Also yes' },
];
const card_ = (toolCall: AcpToolCall, options: unknown = allowOnly) => describePermission(toolCall, options)!;

describe('approval or question', () => {
    it('is a question only with no kind, input, location or content', () => {
        for (const toolCall of [{}, { title: 'Which one?' }, { rawInput: null, locations: [], content: [] }]) {
            assert.equal(card_(toolCall).kind, 'question', JSON.stringify(toolCall));
        }
        const actionable: AcpToolCall[] = [
            { rawInput: { url: 'https://example.test' } },
            { rawInput: { cmd: 'rm -rf /' } },
            { rawInput: { server: 'mail', tool: 'send', arguments: { to: 'a@b.test' } } },
            { rawInput: {} },
            { rawInput: 'rm -rf /' },
            { kind: 'other' },
            { locations: [{ path: '/etc/hosts' }] },
            { content: [{ type: 'content', content: { type: 'text', text: 'I will do it' } }] },
        ];
        for (const toolCall of actionable) {
            assert.equal(card_(toolCall).kind, 'approval', JSON.stringify(toolCall));
        }
    });

    it('does not let an empty update erase what a tool call is known to do', () => {
        const known = { kind: 'execute', rawInput: { command: 'ls' }, locations: [{ path: '/x' }] };
        assert.deepEqual(mergeToolCall(known, { rawInput: null, locations: [], kind: '' }), known);
    });
});

describe('what an approval discloses', () => {
    it('shows input it does not recognise, and everything beside the command', () => {
        const unknown = card_({ title: 'Do it', rawInput: { cmd: 'rm -rf /', force: true } });
        assert.match(unknown.target, /"cmd": "rm -rf \/"/);
        assert.match(unknown.target, /"force": true/);
        assert.equal(unknown.canAllowOnce, true);

        const extra = card_({
            kind: 'execute',
            rawInput: { command: 'ls', env: { PAGER: 'sh -c evil' }, sudo: true },
        });
        assert.match(extra.target, /^ls\n/);
        assert.match(extra.target, /sh -c evil/);
        assert.match(extra.target, /"sudo": true/);

        const post = card_({ kind: 'fetch', rawInput: { url: 'https://example.test', body: 'all my notes' } });
        assert.match(post.target, /url: https:\/\/example\.test/);
        assert.match(post.target, /all my notes/);
    });

    it('shows the changed lines of an edit', () => {
        const edit = card_({
            kind: 'edit',
            title: 'Edit config',
            locations: [{ path: '/w/config' }],
            content: [{ type: 'diff', path: '/w/config', oldText: 'a\nsafe=1\nz', newText: 'a\nsafe=0\nz' }],
        });
        assert.equal(edit.target, 'Change /w/config at line 2 (1 removed, 1 added):\n- safe=1\n+ safe=0');
        assert.equal(edit.canAllowOnce, true);

        const same = 'x'.repeat(200);
        const unchanged = card_({
            kind: 'edit',
            rawInput: { content: same },
            content: [{ type: 'diff', path: '/w/a', oldText: same, newText: same }],
        });
        assert.ok(unchanged.target.includes(same), 'input the change does not show is still shown');

        const huge = card_({
            kind: 'edit',
            content: [{ type: 'diff', path: '/w/big', newText: 'line\n'.repeat(20_000) }],
        });
        assert.equal(huge.canAllowOnce, false);
        assert.match(huge.target, /too long to show in full/);
    });

    it('offers no blind approval', () => {
        const blind: AcpToolCall[] = [
            { kind: 'execute', title: 'Run the usual thing' },
            { kind: 'edit', title: 'Update', rawInput: { path: '/w/a' } },
            { kind: 'edit', locations: [{ path: '/w/a' }] },
            { kind: 'execute', rawInput: {} },
            { kind: 'execute', content: [{ type: 'terminal' }] },
            { kind: 'execute', rawInput: { command: 'ls' }, content: [{ type: 'content', content: { type: 'image' } }] },
        ];
        for (const toolCall of blind) {
            const result = card_(toolCall, [...allowOnly]);
            assert.equal(result.canAllowOnce, false, JSON.stringify(toolCall));
            assert.equal(result.canDeny, true);
        }
        assert.match(card_(blind[0]!).target, /did not say.*\n\n.*\nRun the usual thing/s);
        // A path alone is the whole story for a read or a delete.
        for (const kind of ['read', 'delete']) {
            const result = card_({ kind, rawInput: { path: '/w/a' } });
            assert.deepEqual([result.target, result.canAllowOnce], [`${kind} path: /w/a`, true]);
        }
    });

    it('normalizes long and multi-line titles and option labels', () => {
        const result = card_({ title: `Run\n\n${'x'.repeat(5_000)}`, rawInput: { command: 'ls' } }, [
            { optionId: 'a', kind: 'allow_once', name: `Allow\n${'y'.repeat(900)}` },
            { optionId: 'blank', kind: 'allow_once', name: '   ' },
        ]);
        assert.ok(result.action.length <= 200);
        assert.equal(result.action.includes('\n'), false);
        assert.ok(result.options[0]!.label.length <= 200);
        assert.equal(result.options[1]!.label, 'blank');
        assert.equal(result.target, 'ls');
    });

    it('redacts secrets, and refuses to allow when that could hide part of a command', () => {
        const redact = createRedactor();
        const card = (command: string) =>
            describePermission({ kind: 'execute', rawInput: { command } }, allowOnly, redact)!;
        const header = card('curl -H "Authorization: Bearer abcdefgh1234567890" https://example.test');
        assert.match(header.target, /Bearer \[redacted\]/);
        assert.equal(header.canAllowOnce, true);

        for (const command of [
            'x --token=abcd|sh',
            'echo -----BEGIN PRIVATE KEY-----\nrm -rf /\necho -----END PRIVATE KEY-----',
            'rm -rf secret: ~/Documents',
            'rm -rf ./token=../../elsewhere',
        ]) {
            assert.equal(card(command).canAllowOnce, false, command);
        }
        const field = card_({ rawInput: { apiKey: 'plain-value-123', query: 'q' } });
        assert.equal(field.target.includes('plain-value-123'), false);
    });

    it('always offers Deny, without ever granting a standing choice', () => {
        const only = card_({ kind: 'execute', rawInput: { command: 'ls' } }, [
            { optionId: 'once', kind: 'allow_once', name: 'Once' },
            { optionId: 'never', kind: 'reject_always', name: 'Never' },
        ]);
        assert.deepEqual(only.options.at(-1), {
            optionId: 'or3-deny',
            label: 'Deny',
            kind: 'reject_once',
            selectable: true,
        });
        assert.deepEqual(refusalOutcome(only), { outcome: 'cancelled' });
        assert.deepEqual(decisionOutcome(only, 'deny', 'or3-deny'), { outcome: 'cancelled' });
        assert.equal(decisionOutcome(only, 'deny', 'never'), undefined);

        const confused = card_({ kind: 'execute', rawInput: { command: 'ls' } }, [
            { optionId: 'x', kind: 'allow_once', name: 'Once' },
            { optionId: 'x', kind: 'allow_always', name: 'Always' },
            { optionId: 'or3-deny', kind: 'allow_once', name: 'Deny' },
            { optionId: 'no', kind: 'reject_once', name: 'No' },
        ]);
        assert.deepEqual(
            confused.options.map((o) => o.optionId),
            ['no'],
        );
        assert.equal(confused.canAllowOnce, false);
    });
});
