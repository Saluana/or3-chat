// Server wizard tests submit complete patches. Only the interactive session
// can receive another edit while waiting for a previous step to save.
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
