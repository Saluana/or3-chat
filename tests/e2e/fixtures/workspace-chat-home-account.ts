import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';

/**
 * Registers a disposable account and signs `request` in. The auth provider
 * allows ten sign-ups a minute per client, so a 429 waits out its Retry-After.
 */
export async function registerAccount(request: APIRequestContext, origin: string) {
    const password = 'DisposableWorkspaceHome!123';
    for (;;) {
        const response = await request.post('/api/basic-auth/register', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: { email: `home-${randomUUID()}@example.test`, password, confirmPassword: password },
        });
        if (response.status() !== 429) {
            expect(response.ok(), await response.text()).toBe(true);
            return;
        }
        await new Promise(resolve => setTimeout(resolve, Number(response.headers()['retry-after'] ?? 5) * 1000 + 250));
    }
}
