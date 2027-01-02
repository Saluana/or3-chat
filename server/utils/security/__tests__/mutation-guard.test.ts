import { beforeEach, describe, expect, it } from 'vitest';
import type { H3Event } from 'h3';
import { testRuntimeConfig } from '../../../../tests/setup';
import { requireSameOriginMutation } from '../mutation-guard';
import { requireCloudMutation } from '../cloud-mutation';

const connectOptions = {
    intentHeader: 'x-or3-connect-intent',
    intentValue: 'approve',
    requireJson: true,
} as const;

function makeEvent(headers: Record<string, string | undefined>): H3Event {
    return {
        method: 'POST',
        node: {
            req: { headers },
        },
    } as unknown as H3Event;
}

describe('same-origin mutation guard', () => {
    beforeEach(() => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            security: {
                ...testRuntimeConfig.value.security,
                proxy: {
                    trustProxy: true,
                    forwardedForHeader: 'x-forwarded-for',
                    forwardedHostHeader: 'x-forwarded-host',
                },
            },
        };
    });

    it('accepts exact-origin JSON behind the configured proxy chain', () => {
        const event = makeEvent({
            host: 'internal.local',
            origin: 'https://or3.chat',
            'content-type': 'application/json; charset=utf-8',
            'x-forwarded-host': 'or3.chat',
            'x-forwarded-proto': 'https',
            'x-or3-connect-intent': 'approve',
        });

        expect(() =>
            requireSameOriginMutation(event, connectOptions)
        ).not.toThrow();
    });

    it('accepts an exact-origin Referer when Origin is unavailable', () => {
        const event = makeEvent({
            host: 'internal.local',
            referer: 'https://or3.chat/connect?code=SAFE-CODE-123',
            'content-type': 'application/json',
            'x-forwarded-host': 'or3.chat',
            'x-forwarded-proto': 'https',
            'x-or3-connect-intent': 'approve',
        });

        expect(() =>
            requireSameOriginMutation(event, connectOptions)
        ).not.toThrow();
    });

    it.each([
        {
            name: 'a sibling tunnel origin',
            headers: {
                origin: 'https://attacker.connect.or3.chat',
                'content-type': 'application/json',
                'x-or3-connect-intent': 'approve',
            },
            statusCode: 403,
        },
        {
            name: 'a missing Origin and Referer',
            headers: {
                'content-type': 'application/json',
                'x-or3-connect-intent': 'approve',
            },
            statusCode: 403,
        },
        {
            name: 'a form content type',
            headers: {
                origin: 'https://or3.chat',
                'content-type': 'application/x-www-form-urlencoded',
                'x-or3-connect-intent': 'approve',
            },
            statusCode: 415,
        },
        {
            name: 'a missing intent header',
            headers: {
                origin: 'https://or3.chat',
                'content-type': 'application/json',
            },
            statusCode: 403,
        },
        {
            name: 'the wrong intent value',
            headers: {
                origin: 'https://or3.chat',
                'content-type': 'application/json',
                'x-or3-connect-intent': 'deny',
            },
            statusCode: 403,
        },
    ])('rejects $name', ({ headers, statusCode }) => {
        const event = makeEvent({
            host: 'internal.local',
            'x-forwarded-host': 'or3.chat',
            'x-forwarded-proto': 'https',
            ...headers,
        });

        expect(() => requireSameOriginMutation(event, connectOptions)).toThrow(
            expect.objectContaining({ statusCode })
        );
    });
});

describe('cloud mutation guard', () => {
    beforeEach(() => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            security: {
                ...testRuntimeConfig.value.security,
                allowedOrigins: ['https://client.example.com'],
                proxy: {
                    trustProxy: true,
                    forwardedForHeader: 'x-forwarded-for',
                    forwardedHostHeader: 'x-forwarded-host',
                },
            },
        };
    });

    function cloudEvent(headers: Record<string, string | undefined>): H3Event {
        return makeEvent({
            host: 'internal.local',
            'x-forwarded-host': 'chat.example.com',
            'x-forwarded-proto': 'https',
            'content-type': 'application/json',
            'x-or3-cloud-intent': 'mutation',
            ...headers,
        });
    }

    it.each(['mutation', 'mutation-incarnation-v1'])('admits only intentional Cloud intent %s with unchanged origin/JSON checks', intent => {
        const headers = { origin: 'https://chat.example.com', 'x-or3-cloud-intent': intent };
        expect(() => requireCloudMutation(cloudEvent(headers))).not.toThrow();
        expect(() => requireCloudMutation(cloudEvent({ ...headers, origin: 'https://evil.example.com' }))).toThrow(expect.objectContaining({ statusCode: 403 }));
        expect(() => requireCloudMutation(cloudEvent({ ...headers, 'content-type': 'text/plain' }))).toThrow(expect.objectContaining({ statusCode: 415 }));
    });
    it.each(['mutation-incarnation-v2', 'mutation, mutation-incarnation-v1', ''])('rejects unrecognized intent %s', intent => {
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://chat.example.com', 'x-or3-cloud-intent': intent }))).toThrow(expect.objectContaining({ statusCode: 403 }));
    });

    it('allows exact origin and an explicitly configured credentialed client origin', () => {
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://chat.example.com' }))).not.toThrow();
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://client.example.com' }))).not.toThrow();
    });

    it('rejects sibling origins, form bodies, and missing intent before mutation', () => {
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://evil.example.com' }))).toThrow(expect.objectContaining({ statusCode: 403 }));
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://chat.example.com', 'content-type': 'text/plain' }))).toThrow(expect.objectContaining({ statusCode: 415 }));
        expect(() => requireCloudMutation(cloudEvent({ origin: 'https://chat.example.com', 'x-or3-cloud-intent': undefined }))).toThrow(expect.objectContaining({ statusCode: 403 }));
    });

    it('accepts only originless bearer requests without cookies', () => {
        expect(() => requireCloudMutation(cloudEvent({ authorization: 'Bearer api-token' }))).not.toThrow();
        expect(() => requireCloudMutation(cloudEvent({ authorization: 'Bearer api-token', cookie: 'session=victim' }))).toThrow(expect.objectContaining({ statusCode: 403 }));
    });
});

// The behavioral tests above exercise the guard itself. This inventory also
// fails CI when a new write handler has no declared origin-checking boundary.
it('classifies API writes by their mutation guard or non-cookie authority', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { default: ts } = await import('typescript');
    const exceptions = new Set([
        // Capability, device code, service credential or signed webhook.
        'agents/relay/admit.post', 'connect/device/start.post', 'connect/device/token.post',
        'connect/environments/revoke.post', 'shared-file.post', 'mcp', 'mcp-issuer/[...path]',
        'mcp/attachments/[token]', 'billing/webhook',
        // Read-only POST queries and explicitly GET-only billing registrations.
        'storage/presign-download.post', 'plugins/marketplace/preflight.post', 'sync/pull.post',
        'sync/snapshot.post', 'billing/status', 'billing/admin-account', 'billing/admin-accounts',
        'billing/admin-activity', 'billing/admin-storage', 'billing/admin-quota-impact',
    ]);
    const guarded = new Set([
        'requireMutationOrigin', 'requireSameOriginMutation', 'requireCloudMutation',
        'requireAdminMutation', 'requirePluginMutation', 'requireAgentsAccount',
        'ownerRoute', 'defineAdminUserMutation', 'defineRolloutMutation', 'runSyncHistoryGc',
        'createWebhookDeleteHandler', 'createWebhookTestHandler', 'createWebhookToggleHandler',
        'requireWebhookApiContext', 'accountRequest', 'shopChange',
    ]);
    const admin = new Set(['requireAdminApiContext', 'requireAdminApi', 'requireAdminWebhookApiContext', 'requireSupportAdmin']);
    const mutations = new Map([
        ['billingUser', ['checkout', 'refresh', 'portal']],
        ['connectionRoute', ['connect', 'disconnect', 'poll']],
        ['defineSyncDataHandler', ['push', 'cursor']],
    ]);
    const missing: string[] = [];
    for (const [root, prefix] of [
        ['server/api', ''], ['packages/hosted-billing/runtime/server/routes', 'billing/'],
    ] as const) {
        for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
            if (!file.endsWith('.ts') || /(?:^|\/)__tests__\/|\.(get|head|options)\.ts$/.test(file)) continue;
            const route = prefix + file.slice(0, -3);
            const source = ts.createSourceFile(file, readFileSync(root + '/' + file, 'utf8'), ts.ScriptTarget.Latest);
            const handler = source.statements.find(ts.isExportAssignment);
            if (!handler || exceptions.delete(route)) continue;
            const visited = new Set<string>();
            function checksOrigin(node: import('typescript').Node): boolean {
                if (ts.isCallExpression(node)) {
                    const name = node.expression.getText(source);
                    const option = node.arguments[1];
                    if (guarded.has(name)) return true;
                    if (!visited.has(name)) {
                        visited.add(name);
                        const local = source.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
                        if (local && checksOrigin(local)) return true;
                    }
                    if (admin.has(name) && option && ts.isObjectLiteralExpression(option)) {
                        return option.properties.some(property => {
                            if (!ts.isPropertyAssignment(property) || property.name.getText(source) !== 'mutation') return false;
                            const value = property.initializer;
                            return value.kind === ts.SyntaxKind.TrueKeyword || (ts.isBinaryExpression(value)
                                && value.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
                                && value.left.getText(source) === 'event.method'
                                && ts.isStringLiteral(value.right) && value.right.text === 'POST');
                        });
                    }
                    if (name === 'requireSignupInviteStore' && option?.kind === ts.SyntaxKind.TrueKeyword) return true;
                    const action = name === 'defineSyncDataHandler' ? node.arguments[0] : option;
                    if (action && ts.isStringLiteral(action) && mutations.get(name)?.includes(action.text)) return true;
                    if (route === 'admin/pro/acquire.post' && name === 'defineEventHandler' && node.arguments[0]?.getText(source) === 'acquire') return true;
                }
                return ts.forEachChild(node, child => checksOrigin(child) || undefined) === true;
            }
            if (!checksOrigin(handler)) missing.push(route);
        }
    }
    expect(missing, 'Classify new write handlers by their mutation guard or non-cookie authority').toEqual([]);
    expect([...exceptions], 'Remove stale route classifications').toEqual([]);
});
