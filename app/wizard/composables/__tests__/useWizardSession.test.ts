// Server wizard tests submit complete patches. Only the interactive session
// can receive another edit while waiting for a previous step to save.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchWizardSession, useWebWizardApi } from '~~/server/wizard';
import { nextTick } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultAnswers } from '~~/shared/cloud/wizard/catalog';
import type { WizardSession } from '~~/shared/cloud/wizard/types';
import { useWizardSession } from '../useWizardSession';

afterEach(() => vi.unstubAllGlobals());

function setup() {
    vi.stubGlobal('location', { origin: 'https://setup.example.test' });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const wizard = useWizardSession();
    const session: WizardSession = {
        id: 'fixture', createdAt: '', updatedAt: '', currentStepId: 'provider-auth',
        answers: {
            ...createDefaultAnswers({ instanceDir: '/opt/or3' }),
            wizardMode: 'custom', authProvider: 'supabase', supabaseUrl: 'http://127.0.0.1:54321',
            supabaseAnonKey: 'first-value',
        },
        metadata: { includeSecrets: false },
    };
    wizard.session.value = session;
    wizard.currentStepId.value = session.currentStepId;
    return { wizard, session, fetchMock };
}

it('keeps provider edits made while Next is saving and sends them on the next attempt', async () => {
    const { wizard, session, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(Response.json({ session }));
    const navigation = wizard.goToNextStep();
    expect(wizard.isSaving.value).toBe(true);
    wizard.updateAnswer('supabaseAnonKey', 'corrected-value');
    const advanced = await navigation;
    expect(wizard.answers.value.supabaseAnonKey).toBe('corrected-value');
    expect(advanced).toBe(false);
    expect(wizard.currentStepId.value).toBe('provider-auth');
    fetchMock.mockResolvedValueOnce(Response.json({ session: wizard.session.value }));
    expect(await wizard.goToNextStep()).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
        patch: { supabaseAnonKey: 'corrected-value' },
    });
    expect(wizard.currentStepId.value).toBe('provider-sync');
});

it('prevents a second navigation from racing an in-flight provider patch', async () => {
    const { wizard, session, fetchMock } = setup();
    fetchMock.mockImplementation(async () => Response.json({ session }));
    const first = wizard.goToNextStep();
    const second = wizard.goToStep('target');
    expect(await second).toBe(false);
    expect(await first).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wizard.currentStepId.value).toBe('provider-sync');
});

it('clears a successful connection check when a provider field or step changes', async () => {
    const { wizard, fetchMock } = setup();
    wizard.updateAnswer('authProvider', 'clerk');
    wizard.updateAnswer('clerkSecretKey', 'first-key');
    const result = { success: true, message: 'Clerk verified' };
    fetchMock.mockImplementation(async (_, init) => Response.json(
        init?.method === 'PATCH' ? { session: wizard.session.value } : { result }
    ));
    await wizard.testConnectionForCurrentStep();
    expect(wizard.connectionResult.value).toEqual(result);
    wizard.updateAnswer('clerkSecretKey', 'new-key');
    expect(wizard.connectionResult.value).toBeNull();
    await wizard.testConnectionForCurrentStep();
    expect(wizard.connectionResult.value).toEqual(result);
    wizard.updateAnswer('storageProvider', 's3');
    wizard.currentStepId.value = 'provider-storage';
    expect(wizard.canTestConnection.value).toBe(true);
    expect(wizard.connectionResult.value).toBeNull();
});

it('discards a slow connection result after credentials change in flight', async () => {
    const { wizard, fetchMock } = setup();
    wizard.updateAnswer('storageProvider', 's3');
    wizard.currentStepId.value = 'provider-storage';
    wizard.updateAnswer('s3Bucket', 'old-bucket');
    fetchMock.mockResolvedValueOnce(Response.json({ session: wizard.session.value }));
    fetchMock.mockImplementationOnce(async () => {
        wizard.updateAnswer('s3Bucket', 'new-bucket');
        return Response.json({ result: { success: true, message: 'Old bucket reachable' } });
    });
    expect(await wizard.testConnectionForCurrentStep()).toBeNull();
    expect(wizard.connectionResult.value).toBeNull();
    expect(wizard.isTestingConnection.value).toBe(false);
});

it('defaults blank provider modes on resumed interactive steps', async () => {
    const { wizard, session, fetchMock } = setup();
    // Old disk sessions may still contain raw blank strings.
    Object.assign(session.answers, {
        syncProvider: 'postgresql', storageProvider: 'supabase',
        postgresDatabaseUrl: 'postgresql://localhost/workspaces',
        supabaseBucket: 'originals', supabaseServiceRoleKey: 'fixture',
        postgresConnection: '', supabaseConnection: '  ', supabaseStorageTransfers: '',
    });
    fetchMock.mockImplementation(async () => Response.json({ session: wizard.session.value }));
    for (const id of ['provider-auth', 'provider-sync', 'provider-storage']) {
        wizard.currentStepId.value = id;
        expect(await wizard.goToNextStep(), id).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('catches Supabase setup mistakes before leaving the relevant step or sending a patch', async () => {
    const { wizard, fetchMock } = setup();
    wizard.updateAnswer('syncProvider', 'postgresql');
    wizard.updateAnswer('storageProvider', 'supabase');
    wizard.updateAnswer('supabaseUrl', 'https://project.example.test');
    wizard.updateAnswer('supabaseAnonKey', '');
    wizard.updateAnswer('postgresDatabaseUrl', 'postgresql://db.example.test/or3');
    wizard.updateAnswer('supabaseBucket', 'invalid/bucket');
    wizard.updateAnswer('supabaseServiceRoleKey', '');
    await nextTick();
    const steps = wizard.visibleSteps.value.map(step => step.id);
    fetchMock.mockImplementation(async () => Response.json({ session: wizard.session.value }));
    const cases = [
        ['provider-auth', ['supabaseUrl', 'supabaseAnonKey']],
        ['provider-sync', ['postgresDatabaseUrl']],
        ['provider-storage', ['supabaseBucket', 'supabaseServiceRoleKey']],
    ] as const;
    for (const [id, fields] of cases) {
        wizard.currentStepId.value = id;
        expect(steps.indexOf('review') - steps.indexOf(id)).toBeGreaterThan(1);
        expect(await wizard.goToNextStep()).toBe(false);
        expect(wizard.currentStepId.value).toBe(id);
        for (const field of fields) expect(wizard.fieldErrors.value[field], field).toBeTruthy();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    wizard.currentStepId.value = 'provider-auth';
    wizard.updateAnswer('supabaseConnection', 'tls');
    expect(wizard.fieldErrors.value.supabaseUrl).toBeUndefined();
    wizard.updateAnswer('supabaseAnonKey', 'corrected-key');
    fetchMock.mockResolvedValueOnce(Response.json({ session: wizard.session.value }));
    expect(await wizard.goToNextStep()).toBe(true);
    expect(wizard.currentStepId.value).toBe('provider-sync');
    expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('releases hung saves on timeout, reconciles lost acknowledgements without replaying writes, and times out stalled connection checks', async () => {
    vi.useFakeTimers();
    try {
        const { wizard, session, fetchMock } = setup();
        const hang = (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
            });

        // Case 1: Hung PATCH never reached server -> timeout, reconcile sees stale value, keep local edit, no replay.
        wizard.updateAnswer('supabaseAnonKey', 'unsaved-key');
        fetchMock.mockImplementationOnce(hang);
        fetchMock.mockResolvedValueOnce(Response.json({ session }));
        const firstAttempt = wizard.goToNextStep();
        expect(wizard.isSaving.value).toBe(true);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await firstAttempt).toBe(false);
        expect(wizard.isSaving.value).toBe(false);
        expect(wizard.currentStepId.value).toBe('provider-auth');
        expect(wizard.answers.value.supabaseAnonKey).toBe('unsaved-key');
        expect(wizard.stepSaveMessage.value).toContain('timed out');
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
        expect(fetchMock.mock.calls[1]?.[0]?.toString()).toContain('/api/wizard/session?sessionId=fixture');

        // Case 1b: PATCH returns 200 headers immediately, then stalls during JSON body delivery -> timeout releases UI without replay.
        fetchMock.mockClear();
        const stalledBodyResponse = new Response(new ReadableStream({ start() {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
        fetchMock.mockResolvedValueOnce(stalledBodyResponse);
        fetchMock.mockResolvedValueOnce(Response.json({ session }));
        const bodyStallAttempt = wizard.goToNextStep();
        expect(wizard.isSaving.value).toBe(true);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await bodyStallAttempt).toBe(false);
        expect(wizard.isSaving.value).toBe(false);
        expect(wizard.canNavigateToStep('target')).toBe(true);
        expect(wizard.currentStepId.value).toBe('provider-auth');
        expect(wizard.answers.value.supabaseAnonKey).toBe('unsaved-key');
        expect(wizard.stepSaveMessage.value).toContain('timed out');
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);

        // Case 2: Hung PATCH committed on server (lost ACK) -> reconcile confirms persisted value and advances without a second PATCH.
        fetchMock.mockClear();
        const committedSession: WizardSession = {
            ...wizard.session.value!,
            updatedAt: '2026-12-31T16:10:00.000Z',
            answers: { ...wizard.session.value!.answers },
        };
        fetchMock.mockImplementationOnce(hang);
        fetchMock.mockResolvedValueOnce(Response.json({ session: committedSession }));
        const secondAttempt = wizard.goToNextStep();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await secondAttempt).toBe(true);
        expect(wizard.isSaving.value).toBe(false);
        expect(wizard.currentStepId.value).toBe('provider-sync');
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);

        // Case 3: Hung PATCH committed on server, but user edited again before timeout -> preserve newer edit and stay on step.
        fetchMock.mockClear();
        wizard.currentStepId.value = 'provider-auth';
        wizard.updateAnswer('supabaseAnonKey', 'mid-flight-key');
        const midCommitted: WizardSession = {
            ...wizard.session.value!,
            answers: { ...wizard.session.value!.answers },
        };
        fetchMock.mockImplementationOnce(hang);
        fetchMock.mockResolvedValueOnce(Response.json({ session: midCommitted }));
        const thirdAttempt = wizard.goToNextStep();
        wizard.updateAnswer('supabaseAnonKey', 'newer-local-key');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await thirdAttempt).toBe(false);
        expect(wizard.answers.value.supabaseAnonKey).toBe('newer-local-key');
        expect(wizard.currentStepId.value).toBe('provider-auth');

        // Case 4: Stalled connection check releases button state cleanly on timeout.
        fetchMock.mockClear();
        wizard.updateAnswer('storageProvider', 's3');
        wizard.currentStepId.value = 'provider-storage';
        wizard.updateAnswer('s3Bucket', 'my-bucket');
        fetchMock.mockResolvedValueOnce(Response.json({ session: wizard.session.value }));
        fetchMock.mockImplementationOnce(hang);
        const connCheck = wizard.testConnectionForCurrentStep();
        await vi.advanceTimersByTimeAsync(25_000);
        const result = await connCheck;
        expect(result).toMatchObject({ success: false });
        expect(result?.message).toContain('timed out');
        expect(wizard.isTestingConnection.value).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it.each([true, false])('keeps the destination stack after losing the target save acknowledgement (GET succeeds=%s)', async reconcile => {
    const home = await mkdtemp(join(tmpdir(), 'or3-wizard-retry-'));
    vi.stubEnv('OR3_CLOUD_WIZARD_HOME', home);
    try {
        const { wizard, fetchMock } = setup();
        const api = useWebWizardApi();
        const destination = await mkdtemp(join(home, 'destination-'));
        await writeFile(join(destination, '.env'), [
            'OR3_AUTH_PROVIDER=supabase',
            'OR3_SYNC_PROVIDER=sqlite',
            'NUXT_PUBLIC_STORAGE_PROVIDER=supabase',
            'OR3_SUPABASE_URL=http://localhost:54321',
            'OR3_SUPABASE_ANON_KEY=destination-anon',
            'OR3_SUPABASE_SERVICE_ROLE_KEY=destination-service',
            'OR3_SUPABASE_BUCKET=originals',
            'OR3_ADMIN_PASSWORD=DestinationPassword123!', '',
        ].join('\n'));
        const initial = await api.createSession({ instanceDir: home });
        expect(initial.answers.wizardMode).toBe('preset-local');
        wizard.session.value = initial;
        wizard.currentStepId.value = 'target';
        wizard.updateAnswer('targetAdvancedEnabled', true);
        wizard.updateAnswer('instanceDir', destination);
        const requests: Parameters<typeof patchWizardSession>[0][] = [];
        let committed: WizardSession | undefined;
        fetchMock.mockImplementation(async (_, init) => {
            if (init?.method === 'PATCH') {
                const body = JSON.parse(String(init.body)) as Parameters<typeof patchWizardSession>[0];
                requests.push(body);
                const session = await patchWizardSession(body);
                if (!committed) {
                    committed = session;
                    throw Object.assign(new Error('Lost acknowledgement'), { name: 'TimeoutError' });
                }
                return Response.json({ session });
            }
            if (!reconcile) throw new TypeError('Offline');
            return Response.json({ session: await api.resumeSession(initial.id) });
        });
        expect(await wizard.goToNextStep()).toBe(reconcile);
        if (!reconcile) {
            expect(await wizard.goToNextStep()).toBe(true);
            expect(requests[1]?.requestId).toBe(requests[0]?.requestId);
        }
        expect(requests).toHaveLength(reconcile ? 1 : 2);
        expect(requests[0]?.requestId).toBeTruthy();
        expect(requests[0]?.patch).not.toHaveProperty('wizardMode');
        expect(wizard.session.value?.currentStepId).toBe(committed?.currentStepId);
        expect(wizard.answers.value).toMatchObject({
            instanceDir: destination, wizardMode: 'custom', authProvider: 'supabase',
            storageProvider: 'supabase', syncProvider: 'sqlite', supabaseServiceRoleKey: 'destination-service',
        });
        const plan = await api.apply(initial.id, { dryRun: true });
        expect(plan.envUpdates.OR3_SUPABASE_SERVICE_ROLE_KEY).toBe('destination-service');
        // A subsequent explicit template choice is a different operation.
        wizard.currentStepId.value = 'target';
        wizard.updateAnswer('wizardMode', 'preset-local');
        expect(await wizard.saveStep()).toBe(true);
        expect(requests.at(-1)?.requestId).not.toBe(requests[0]?.requestId);
        expect(requests.at(-1)?.patch.wizardMode).toBe('preset-local');
        expect(wizard.answers.value.authProvider).toBe('basic-auth');
    } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
    }
});
