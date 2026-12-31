// Server wizard tests submit complete patches. Only the interactive session
// can receive another edit while waiting for a previous step to save.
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
