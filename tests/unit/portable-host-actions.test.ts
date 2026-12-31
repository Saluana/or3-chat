import { describe, expect, it } from 'vitest'
import {
    HOST_ACTIONS,
    MAX_HOST_ACTION_CONTENT_CHARS,
    MAX_HOST_ACTION_TITLE_CHARS,
    chatTitleFrom,
    planHostAction,
    readHostActionRpcPayload,
    tipTapToText,
} from '../../app/utils/plugins/portable-host-actions'

/**
 * Phase 9 (R7, R11, R20.AC3): writes a portable plugin asks for are planned by
 * the host from validated plugin output and the host's own selection context.
 */
describe('portable host actions', () => {
    it('plans a new document from a validated result', () => {
        const result = planHostAction({
            action: HOST_ACTIONS.createDocument,
            payload: { title: '  Summary  ', content: '# Heading\n\nBody' },
        })
        expect(result).toEqual({
            ok: true,
            plan: {
                kind: 'create-document',
                title: 'Summary',
                content: '# Heading\n\nBody',
                requiresConfirmation: false,
            },
        })
    })

    it('requires the selection the host opened with for a replace, never a plugin-named target', () => {
        const payload = { title: 'Suggested rename', content: '  new text  ', documentId: 'other-doc' }
        const refused = planHostAction({
            action: HOST_ACTIONS.replaceDocument,
            payload,
            selectedDocumentId: null,
        })
        expect(refused).toMatchObject({ ok: false, code: 'selection-required' })

        const planned = planHostAction({
            action: HOST_ACTIONS.replaceDocument,
            payload,
            selectedDocumentId: 'doc_1',
        })
        expect(planned).toEqual({
            ok: true,
            plan: {
                kind: 'replace-document',
                documentId: 'doc_1',
                title: null,
                content: 'new text',
                requiresConfirmation: true,
            },
        })
    })

    it('keeps the full title and content at the inclusive document limits', () => {
        const title = 't'.repeat(MAX_HOST_ACTION_TITLE_CHARS)
        const content = 'x'.repeat(MAX_HOST_ACTION_CONTENT_CHARS)
        expect(planHostAction({ action: HOST_ACTIONS.createDocument, payload: { title, content } })).toEqual({
            ok: true,
            plan: { kind: 'create-document', title, content, requiresConfirmation: false },
        })
    })

    it('refuses empty, oversized or non-object payloads with actionable codes', () => {
        expect(planHostAction({ action: HOST_ACTIONS.createDocument, payload: null })).toMatchObject({
            ok: false,
            code: 'payload-required',
        })
        expect(
            planHostAction({ action: HOST_ACTIONS.createDocument, payload: { content: '   ' } }),
        ).toMatchObject({ ok: false, code: 'content-required' })
        expect(
            planHostAction({
                action: HOST_ACTIONS.createDocument,
                payload: { content: 'x'.repeat(MAX_HOST_ACTION_CONTENT_CHARS + 1) },
            }),
        ).toMatchObject({ ok: false, code: 'content-required' })
        expect(planHostAction({ action: 'host.unknown', payload: { content: 'x' } })).toMatchObject({
            ok: false,
            code: 'unknown-host-action',
        })
    })

    it('plans a chat continuation with a bounded title', () => {
        const content = `## ${'x'.repeat(61)}\n\nDetails here`
        const result = planHostAction({
            action: HOST_ACTIONS.continueInChat,
            payload: { title: 't'.repeat(MAX_HOST_ACTION_TITLE_CHARS + 1), content },
        })
        expect(result).toEqual({
            ok: true,
            plan: {
                kind: 'continue-in-chat',
                title: `${'x'.repeat(57)}…`,
                content,
                requiresConfirmation: false,
            },
        })
    })

    it('converts a stored document into readable text for a first action', () => {
        const text = tipTapToText({
            type: 'doc',
            content: [
                { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
                {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'First ' }, { type: 'text', text: 'sentence.' }],
                },
                {
                    type: 'bulletList',
                    content: [
                        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] },
                        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Two' }] }] },
                    ],
                },
                { type: 'paragraph', content: [] },
            ],
        })
        expect(text).toBe('## Title\nFirst sentence.\n- One\n- Two')
        expect(tipTapToText(null)).toBe('')
        expect(tipTapToText({ type: 'doc', content: [] })).toBe('')
    })

    it('preserves hard breaks and nested block boundaries as text', () => {
        const text = tipTapToText({
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [
                        { type: 'text', text: 'First line' },
                        { type: 'hardBreak' },
                        { type: 'text', text: 'Second line' },
                    ],
                },
                {
                    type: 'listItem',
                    content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'Item' }] },
                        {
                            type: 'bulletList',
                            content: [
                                {
                                    type: 'listItem',
                                    content: [
                                        { type: 'paragraph', content: [{ type: 'text', text: 'Nested' }] },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        })
        expect(text).toBe('First line\nSecond line\n- Item\n- Nested')
    })

    it('derives a compact single-line chat title', () => {
        expect(chatTitleFrom('\n\n# Title\nbody')).toBe('Title')
        expect(chatTitleFrom('   ')).toBe('Continued result')
        expect(chatTitleFrom('x'.repeat(60))).toBe('x'.repeat(60))
    })

    it('unwraps the RPC envelope a host action call actually resolves to', () => {
        // `callPlugin()` resolves to `{ ok, result }`; reading the envelope as
        // the payload made every successful write look empty.
        const success = readHostActionRpcPayload({
            ok: true,
            result: { title: 'Summary', content: '# Body' },
        })
        expect(success).toEqual({
            ok: true,
            payload: { title: 'Summary', content: '# Body' },
        })
        expect(readHostActionRpcPayload({ ok: true, result: 'text' })).toMatchObject({
            ok: false,
            code: 'payload-required',
        })
    })

    it('surfaces a structured RPC refusal instead of inventing an empty payload', () => {
        expect(
            readHostActionRpcPayload({ ok: false, code: 'quota-exceeded', message: 'No budget' })
        ).toEqual({ ok: false, code: 'quota-exceeded', message: 'No budget' })
        expect(readHostActionRpcPayload(undefined)).toMatchObject({ ok: false, code: 'payload-required' })
    })

})
