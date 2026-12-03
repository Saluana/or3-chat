import { describe, expect, it } from 'vitest';
import { ui } from '@or3/plugin-sdk/ui';
import {
    PORTABLE_UI_MAX_ITEMS,
    portableGradientCss,
    portableHexValue,
    portableShadowCss,
    renderSanitizedMarkdown,
    validatePortableUiNode,
    type PortableUiNode,
} from '../ui-primitives';

describe('portable UI primitives (4.5)', () => {
    it('accepts every declared primitive from the typed author wrapper', () => {
        const nodes: PortableUiNode[] = [
            ui.text('hello'),
            ui.markdown('**bold**'),
            ui.link('docs', 'https://example.com/docs'),
            ui.column(ui.text('a'), ui.row(ui.text('b'))),
            ui.box(ui.text('c')),
            ui.form('settings', [
                ui.textField('name', 'Name', { value: 'x', required: true }),
                ui.textarea('notes', 'Notes', { rows: 5 }),
                ui.select('mode', 'Mode', [
                    { value: 'a', label: 'A' },
                    { value: 'b', label: 'B' },
                ]),
                ui.toggle('enabled', 'Enabled', { value: true }),
                ui.button('save', 'Save', 'save'),
            ]),
            ui.table([{ key: 'k', label: 'Key' }], [{ k: 'v' }], 'caption'),
            ui.list([{ label: 'one', description: 'first' }], true),
            ui.progress(3, { max: 10, label: 'Working' }),
            ui.result('Summary', 'text'),
            ui.openDocument('Open', 'doc_1'),
            ui.openPane('Open pane', 'pane_1'),
        ];

        const validated = nodes.map((node) => validatePortableUiNode(node));
        expect(validated.every((entry) => entry.ok)).toBe(true);
    });

    it('rejects functions, components, unknown types and off-policy links', () => {
        expect(
            validatePortableUiNode({ type: 'button', id: 'b', label: 'x', action: 'a', onClick: () => {} })
        ).toMatchObject({ ok: false, code: 'ui-invalid-node' });

        expect(validatePortableUiNode({ type: 'component', name: 'ChatInput' })).toMatchObject({
            ok: false,
        });

        expect(validatePortableUiNode(ui.link('bad', 'http://example.com'))).toMatchObject({
            ok: false,
        });

        expect(validatePortableUiNode(ui.link('bad', 'javascript:alert(1)'))).toMatchObject({
            ok: false,
        });

        expect(
            validatePortableUiNode({
                type: 'box',
                children: [{ type: 'iframe', src: 'https://evil.example' }],
            })
        ).toMatchObject({ ok: false });

        expect(validatePortableUiNode({ type: 'field.text', id: 'not a valid id!', label: 'x' })).toMatchObject(
            { ok: false }
        );
    });

    it('bounds values so a tree cannot flood the renderer', () => {
        expect(
            validatePortableUiNode({
                type: 'list',
                items: Array.from({ length: PORTABLE_UI_MAX_ITEMS + 1 }, () => ({ label: 'x' })),
            })
        ).toMatchObject({ ok: false, message: expect.stringContaining('exceed') });

        expect(validatePortableUiNode(ui.text('x'.repeat(9 * 1024)))).toMatchObject({
            ok: false,
        });

        expect(validatePortableUiNode({ type: 'progress', value: Number.NaN })).toMatchObject({
            ok: false,
        });
    });

    it('strips unknown keys and clamps progress into range', () => {
        const text = validatePortableUiNode({
            type: 'text',
            text: 'hi',
            style: 'background: url(https://evil)',
            class: 'publisher-class',
        });
        expect(text).toEqual({ ok: true, node: { type: 'text', text: 'hi' } });

        const progress = validatePortableUiNode({ type: 'progress', value: 500, max: 100 });
        expect(progress).toMatchObject({ ok: true, node: { value: 100, max: 100 } });
    });

    it('accepts bounded live field actions and does not leak extra publisher keys', () => {
        expect(
            validatePortableUiNode({
                type: 'field.text',
                id: 'query',
                label: '',
                search: true,
                onChange: 'tasks.search',
                onInput: 'publisher-owned-handler',
            })
        ).toEqual({
            ok: true,
            node: {
                type: 'field.text',
                id: 'query',
                label: '',
                search: true,
                onChange: 'tasks.search',
            },
        });
        expect(
            validatePortableUiNode({
                type: 'field.select',
                id: 'filter',
                label: 'Filter',
                options: [{ value: 'all', label: 'All tasks' }],
                onChange: 'not valid!',
            })
        ).toMatchObject({ ok: false, code: 'ui-invalid-node' });
        expect(
            validatePortableUiNode({
                type: 'button',
                id: 'add',
                label: 'Add task',
                action: 'tasks.add',
                submit: true,
            })
        ).toEqual({
            ok: true,
            node: {
                type: 'button',
                id: 'add',
                label: 'Add task',
                action: 'tasks.add',
                submit: true,
            },
        });
    });

    it('sanitizes markdown so publisher text cannot inject markup', () => {
        const cases: Array<[string, string]> = [
            ['<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
            ['<img src=x onerror=alert(1)>', '&lt;img src=x onerror=alert(1)&gt;'],
            ['[click](javascript:alert(1))', '[click](javascript:alert(1))'],
            ['<a href="https://evil">x</a>', '&lt;a href=&quot;https://evil&quot;&gt;x&lt;/a&gt;'],
        ];
        for (const [input, expectedFragment] of cases) {
            const html = renderSanitizedMarkdown(input);
            expect(html).not.toContain('<script');
            expect(html).not.toContain('<img');
            expect(html).not.toContain('href="javascript:');
            expect(html).toContain(expectedFragment);
        }
    });

    it('renders the supported markdown subset', () => {
        expect(renderSanitizedMarkdown('**bold**')).toContain('<strong>bold</strong>');
        expect(renderSanitizedMarkdown('*italic*')).toContain('<em>italic</em>');
        expect(renderSanitizedMarkdown('`code`')).toContain('<code>code</code>');
        expect(renderSanitizedMarkdown('- a\n- b')).toContain('<ul>');
        expect(renderSanitizedMarkdown('1. a\n2. b')).toContain('<ol>');
        expect(
            renderSanitizedMarkdown('[docs](https://example.com)')
        ).toContain('href="https://example.com"');
        expect(renderSanitizedMarkdown('first\n\nsecond')).toContain('<p>first</p>');
    });
});

it('validates task-like item controls without accepting publisher markup or invalid state',()=>{
 expect(validatePortableUiNode({type:'item',id:'task-1',label:'<script>x</script>',action:'toggle',checked:false,deleteAction:'remove'})).toMatchObject({ok:true,node:{type:'item',checked:false,deleteAction:'remove'}});
 expect(validatePortableUiNode({type:'item',id:'task-1',label:'Task',action:'toggle',checked:'yes'})).toMatchObject({ok:false});
 expect(validatePortableUiNode({type:'heading',text:'Tasks',level:8})).toMatchObject({ok:false});
});

describe('visual primitives (or3-portable-visual-v1)', () => {
    const accepted = (raw: unknown): PortableUiNode => {
        const result = validatePortableUiNode(raw);
        if (!result.ok) throw new Error(result.message);
        return result.node;
    };
    const rejected = (raw: unknown): string => {
        const result = validatePortableUiNode(raw);
        expect(result.ok).toBe(false);
        return result.ok ? '' : result.message;
    };

    it('accepts the typed builders and normalizes colors and angles', () => {
        expect(accepted(ui.swatch('#FF0000', 'Start', { textColor: '#FFFFFF' }))).toEqual({
            type: 'swatch', color: '#ff0000', label: 'Start', textColor: '#ffffff',
        });
        expect(accepted(ui.gradient('Preview', 450, [{ color: '#FF0000' }, { color: '#0000ff', position: 100 }]))).toEqual({
            type: 'gradient', label: 'Preview', angle: 90, stops: [{ color: '#ff0000' }, { color: '#0000ff', position: 100 }],
        });
        expect(accepted(ui.shadow('Card', [{ x: 0, y: 4, blur: 12, spread: 0, color: '#000000', opacity: 0.25, inset: false }], { surface: 'light' })))
            .toEqual({ type: 'shadow', label: 'Card', surface: 'light', shadows: [{ x: 0, y: 4, blur: 12, spread: 0, color: '#000000', opacity: 0.25 }] });
        expect(accepted(ui.colorField('start', 'Start color', { value: '#f0', onChange: 'change' }))).toMatchObject({ type: 'field.color', value: '#f0' });
        expect(accepted(ui.range('blur', 'Blur', { min: 0, max: 100, step: 1, unit: 'px', value: '12', onChange: 'change' })))
            .toEqual({ type: 'field.range', id: 'blur', label: 'Blur', min: 0, max: 100, step: 1, unit: 'px', value: '12', onChange: 'change' });
        expect(accepted({ type: 'field.textarea', id: 'text', label: 'Text', onChange: 'change' })).toMatchObject({ onChange: 'change' });
    });

    it('refuses anything that is not a bare hex color or a bounded number', () => {
        for (const color of ['red', '#fff', '#ff0000;background:url(https://x)', 'var(--ui-primary)', '#ff0000 0%, url(x)', 'expression(alert(1))', 7]) {
            expect(rejected({ type: 'swatch', color, label: 'x' })).toContain('hex color');
            expect(rejected({ type: 'gradient', label: 'x', angle: 0, stops: [{ color }, { color: '#000000' }] })).toContain('hex color');
            expect(rejected({ type: 'shadow', label: 'x', shadows: [{ x: 0, y: 0, blur: 0, spread: 0, color }] })).toContain('hex color');
        }
        expect(rejected({ type: 'swatch', color: '#000000', label: 'x', textColor: 'white' })).toContain('hex color');
        const layer = { x: 0, y: 4, blur: 12, spread: 0, color: '#000000' };
        for (const bad of [{ blur: -1 }, { x: 1e9 }, { y: '4px' }, { spread: Number.NaN }, { opacity: 2 }, { inset: 'yes' }]) {
            expect(rejected({ type: 'shadow', label: 'x', shadows: [{ ...layer, ...bad }] })).toMatch(/must be/);
        }
        expect(rejected({ type: 'shadow', label: 'x', shadows: Array(5).fill(layer) })).toContain('1 to 4 layers');
        expect(rejected({ type: 'shadow', label: 'x', shadows: [layer], surface: 'url(x)' })).toContain('surface');
        expect(rejected({ type: 'gradient', label: 'x', angle: 0, stops: [{ color: '#000000' }] })).toContain('2 to 8 stops');
        expect(rejected({ type: 'gradient', label: 'x', angle: '90deg', stops: [{ color: '#000000' }, { color: '#ffffff' }] })).toContain('gradient.angle');
        expect(rejected({ type: 'gradient', label: 'x', angle: 0, stops: [{ color: '#000000', position: 101 }, { color: '#ffffff' }] })).toContain('position');
        expect(rejected({ type: 'field.range', id: 'r', label: 'R', min: 5, max: 5 })).toContain('greater than min');
        expect(rejected({ type: 'field.range', id: 'r', label: 'R', min: 0, max: 5, unit: 'pixels!!!' })).toContain('unit');
        expect(rejected({ type: 'field.color', id: 'c', label: 'C', onChange: 'not an id' })).toContain('onChange');
    });

    it('builds CSS only from validated tokens', () => {
        expect(portableGradientCss({ angle: 90, stops: [{ color: '#ff0000' }, { color: '#0000ff', position: 62.5 }] }))
            .toBe('linear-gradient(90deg, #ff0000, #0000ff 62.5%)');
        expect(portableShadowCss([
            { x: 0, y: 4, blur: 12, spread: 0, color: '#000000', opacity: 0.25 },
            { x: -1, y: 0, blur: 0, spread: 2, color: '#3366cc', inset: true },
        ])).toBe('0px 4px 12px 0px rgb(0 0 0 / 0.25), inset -1px 0px 0px 2px #3366cc');
        expect(portableHexValue(' #3B8 ')).toBe('#33bb88');
        expect(portableHexValue('#3b82')).toBeNull();
    });
});
