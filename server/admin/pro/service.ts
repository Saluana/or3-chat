import type { z } from 'zod';
import type { ProConnection, ProResult } from '~~/shared/pro/connection';
import type { connectBody, disconnectBody } from './contracts';
import { ConnectionChanged, createProStore, digest, type ProConfig, type Snapshot } from './store';
import { createProTransport, failure } from './transport';

type View = Exclude<ProConnection, { state: 'unconfigured' }>;
type Response = Promise<ProResult<ProConnection>>;
const success = (value: View) => ({ ok: true as const, value });

export function createProService(config: ProConfig) {
    const store = createProStore(config);
    const api = createProTransport(config.registryOrigin);
    const marketplaceUrl = config.registryOrigin + '/pro';
    async function current(revision: string) {
        const snapshot = await store.read();
        if (snapshot.revision !== revision) throw new ConnectionChanged();
        return snapshot;
    }
    function summary({ data, revision, unreadable }: Snapshot): View {
        const { pending, active } = data;
        const base = {
            revision,
            marketplaceUrl,
            revokePending: !!data.revokePending,
            link: active?.link ?? null,
            pairing: null,
        };
        if (unreadable) return { ...base, state: 'unreadable' };
        if (pending && Date.parse(pending.expiresAt) > Date.now()) {
            const { label, role, code, expiresAt } = pending;
            return {
                ...base,
                state: 'pairing',
                pairing: {
                    label,
                    role,
                    code,
                    expiresAt,
                    verificationUrl: marketplaceUrl + '/connect',
                    retryAfterMs: Math.max(0, pending.nextPollAt - Date.now()),
                },
            };
        }
        return {
            ...base,
            state: active ? 'offline' : 'disconnected',
            ...(pending ? { outcome: 'expired' as const } : {}),
        };
    }
    async function status(): Response {
        const snapshot = await store.read();
        const view = summary(snapshot);
        const active = snapshot.data.active;
        if (!active || view.pairing) return success(view);
        const result = await api.status(active.token);
        await current(snapshot.revision);
        if (!result.ok) {
            if (
                result.failure.code === 'pro-link-invalid' ||
                result.failure.code === 'pro-link-changed'
            ) {
                view.state = Date.parse(active.link.linkExpiresAt) <= Date.now() ? 'expired' : 'revoked';
            }
            return success(view);
        }
        const { purchase, ...link } = result.value;
        if (
            active.link.siteId !== link.siteId ||
            active.link.role !== link.role ||
            Date.parse(link.linkExpiresAt) <= Date.now()
        ) {
            return failure('pro-invalid-response');
        }
        return success({ ...view, state: 'linked', link, purchase });
    }
    async function connect(input: z.infer<typeof connectBody>): Response {
        const { data, unreadable } = await current(input.revision);
        if ((data.active || unreadable) && !input.replace) return failure('pro-link-changed');
        const result = await api.start({
            role: input.role,
            label: input.label,
            deploymentFingerprint: digest(config.instanceId),
        });
        if (!result.ok) return result;
        const { pairing, secret, retryAfterMs } = result.value;
        const { id, role, label, code, expiresAt } = pairing;
        const delay = Math.max(5000, retryAfterMs);
        const next = await store.write(input.revision, {
            ...data,
            revokePending: !!unreadable || !!data.revokePending,
            pending: { id, role, label, code, expiresAt, secret, nextPollAt: Date.now() + delay, delay },
        });
        return success(summary(next));
    }

    // Erase the old local credential first. A crash or outage leaves a durable
    // reminder to revoke the old slot in Marketplace, never a usable fallback.
    async function retire(snapshot: Snapshot, token: string, previousWarning: boolean) {
        const result = await api.disconnect(token);
        if (previousWarning || (!result.ok && result.failure.code !== 'pro-link-invalid'))
            return snapshot;
        return store.write(snapshot.revision, { ...snapshot.data, revokePending: false });
    }
    async function disconnect(input: z.infer<typeof disconnectBody>): Response {
        const { data, unreadable } = await current(input.revision);
        if ('acknowledgeRevocation' in input) {
            if (!data.revokePending || unreadable) return failure('pro-link-changed');
            await store.write(input.revision, { ...data, revokePending: false });
            return status();
        }
        if ('cancelPairing' in input) {
            if (!data.pending) return failure('pro-link-changed');
            await store.write(input.revision, { ...data, pending: undefined });
            return status();
        }
        const next = await store.write(input.revision, {
            revokePending: !!(unreadable || data.active || data.revokePending),
        });
        return success(
            summary(data.active ? await retire(next, data.active.token, !!data.revokePending) : next)
        );
    }
    async function poll(revision: string): Response {
        const snapshot = await current(revision);
        const { data } = snapshot;
        const { pending, active } = data;
        if (!pending) return failure('pro-link-changed');
        async function finish(expected: string, outcome: View['outcome']) {
            await store.write(expected, { ...data, pending: undefined });
            const result = await status();
            if (result.ok && result.value.state !== 'unconfigured') result.value.outcome = outcome;
            return result;
        }
        if (Date.parse(pending.expiresAt) <= Date.now()) return finish(revision, 'expired');
        if (pending.nextPollAt > Date.now()) return success(summary(snapshot));
        // Fence duplicate consumers without holding a lock across the network.
        const reserved = await store.write(revision, {
            ...data,
            pending: { ...pending, nextPollAt: Date.now() + 15_000 },
        });
        const result = await api.poll(pending.id, pending.secret);
        const defer = async (retry: number, interrupted: boolean) => {
            const delay = Math.max(retry, Math.min(30_000, pending.delay + 2500));
            const next = await store.write(reserved.revision, {
                ...data,
                pending: { ...pending, delay, nextPollAt: Date.now() + delay },
            });
            return success({ ...summary(next), interrupted });
        };
        if (!result.ok) {
            if (result.failure.retryable) return defer(result.failure.retryAfterMs ?? 0, true);
            return finish(reserved.revision, 'unavailable');
        }
        const value = result.value;
        if (value.status === 'pending') return defer(value.retryAfterMs, false);
        if (value.status !== 'linked') return finish(reserved.revision, value.status);
        const { token, link } = value;
        if (link.role !== pending.role || Date.parse(link.linkExpiresAt) <= Date.now()) {
            await api.disconnect(token);
            return failure('pro-invalid-response');
        }
        let next: Snapshot;
        try {
            next = await store.write(reserved.revision, {
                active: { link, token },
                revokePending: !!(data.revokePending || active),
            });
        } catch (error) {
            // A concurrent disconnect or cancellation won the local race.
            await api.disconnect(token);
            throw error;
        }
        if (active) await retire(next, active.token, !!data.revokePending);
        return status();
    }
    return { status, connect, poll, disconnect };
}
