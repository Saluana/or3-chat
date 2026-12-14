import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineNitroPlugin } from 'nitropack/runtime';

export default defineNitroPlugin(app => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input, options) => {
        if (!String(input).startsWith('https://api.cloudflare.com/')) return original(input, options);
        const body = JSON.parse(String(options?.body));
        if (body.to !== 'recipient@example.test' || !body.text.includes('https://mail.example.test/?invite='))
            throw new Error('Unexpected fixture message');
        await appendFile(join(process.env.OR3_ADMIN_DATA_DIR!, 'mail-test'), 'sent\n');
        return Response.json({ success: true, result: { queued: [body.to] } });
    }) as typeof fetch;
    app.hooks.hook('close', () => { globalThis.fetch = original; });
});
