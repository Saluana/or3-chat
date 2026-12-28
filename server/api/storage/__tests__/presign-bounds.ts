import type { H3Event } from 'h3';
import { describe, expect, it, type Mock } from 'vitest';
import { STORAGE_CONTROL_BODY_LIMIT_BYTES } from '../../../utils/security/limited-json-body';
import { resolveSessionContextMock } from './control-fixture';

export function checkPresignBodyBounds({
    load,
    readBodyMock,
    makeValidBody,
    presignMock,
}: {
    load: () => Promise<(event: H3Event) => Promise<unknown>>;
    readBodyMock: Mock;
    makeValidBody: () => object;
    presignMock: Mock;
}) {
    // Regression: the body was parsed by the unbounded framework reader before
    // authentication, so a body of any size was buffered. Failure cases: a large
    // body is read instead of refused; the refusal is not a 413; the request
    // still reaches the session or the storage adapter; a hostile shape (JSON
    // null, a primitive) is not a plain 400.
    describe('request body bounds', () => {
        const tooLarge = STORAGE_CONTROL_BODY_LIMIT_BYTES + 1;
        const streamed = (chunks: Buffer[]) => ({
            headers: {},
            async *[Symbol.asyncIterator]() {
                for (const chunk of chunks) yield chunk;
            },
        });

        it('rejects a declared oversized body with 413 before reading it', async () => {
            const handler = await load();
            readBodyMock.mockResolvedValue(makeValidBody());
            const event = { context: {}, node: { req: { headers: { 'content-length': String(tooLarge) } } } } as unknown as H3Event;

            await expect(handler(event)).rejects.toMatchObject({ statusCode: 413 });

            expect(readBodyMock).not.toHaveBeenCalled();
            expect(resolveSessionContextMock).not.toHaveBeenCalled();
            expect(presignMock).not.toHaveBeenCalled();
        });

        it('rejects an oversized chunked body with 413 as soon as the limit is crossed', async () => {
            const handler = await load();
            const body = { ...makeValidBody(), padding: 'x'.repeat(tooLarge) };
            readBodyMock.mockResolvedValue(body);
            const bytes = Buffer.from(JSON.stringify(body));
            const request = {
                headers: {},
                async *[Symbol.asyncIterator]() {
                    yield bytes.subarray(0, tooLarge - 100);
                    yield bytes.subarray(tooLarge - 100);
                    throw new Error('the reader continued past the limit');
                },
            };

            await expect(handler({ context: {}, node: { req: request } } as unknown as H3Event)).rejects.toMatchObject({ statusCode: 413 });

            expect(resolveSessionContextMock).not.toHaveBeenCalled();
            expect(presignMock).not.toHaveBeenCalled();
        });

        it.each([
            ['JSON null', 'null'],
            ['a JSON string', '"foo"'],
            ['a JSON number', '123'],
            ['malformed JSON', '{"workspace_id": '],
        ])('answers 400 for %s', async (_label, raw) => {
            const handler = await load();

            await expect(handler({ context: {}, node: { req: streamed([Buffer.from(raw)]) } } as unknown as H3Event))
                .rejects.toMatchObject({ statusCode: 400 });

            expect(presignMock).not.toHaveBeenCalled();
        });
    });
}
