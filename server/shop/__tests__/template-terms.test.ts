import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { offerFor } from '../access';
import { installedRelease, type InstalledRelease } from '../release';
import { shopPlugin, getPlugin } from '../service';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { dismissRecommended, saveRecommended, setUpTemplatePlugin, templateTerms } from '../templates';

vi.mock('../../admin/plugins/enable-approved-plugin');
vi.mock('../../admin/stores/registry');
vi.mock('../access', () => ({ offerFor: vi.fn() }));
vi.mock('../release', () => ({ installedRelease: vi.fn(), reviewProblem: () => null }));
vi.mock('../service', () => ({
    shopOpen: () => true,
    shopPlugin: vi.fn(),
    getPlugin: vi.fn(),
}));

const id = 'shop.reports';
const event = { context: {} } as H3Event;
const session = { workspace: { id: 'workspace' }, user: { id: 'user' } } as SessionContext;
const packageDigest = `sha256-${'a'.repeat(64)}` as const;

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(offerFor).mockResolvedValue({
        revision: 1, terms: { kind: 'free' }, listed: true, externalCostNote: null,
    } as Awaited<ReturnType<typeof offerFor>>);
});

it('preserves dismissed recommendations on retry with a get/set provider', async () => {
    let saved: string | null = null;
    vi.mocked(getWorkspaceSettingsStore).mockReturnValue({
        get: async () => saved,
        set: async (_workspace, _key, value) => { saved = value; },
    });
    const items = [{ pluginId: id, name: 'Reports', description: '', optional: true }];
    await saveRecommended(event, 'workspace', items);
    await dismissRecommended(event, 'workspace', id);
    await saveRecommended(event, 'workspace', items);
    expect(JSON.parse(saved ?? '[]')).toEqual([{ ...items[0], dismissed: true }]);
});

describe('template plugin consent', () => {
    it('changes the fingerprint when a listed plugin becomes available on the same terms', async () => {
        vi.mocked(installedRelease).mockResolvedValueOnce('not-installed').mockResolvedValueOnce({
            approved: { packageTreeSha256: packageDigest },
        } as InstalledRelease);
        const eligible = new Set([id]);
        const unavailable = await templateTerms(event, [id], eligible);
        const available = await templateTerms(event, [id], eligible);
        expect(unavailable.terms).not.toBe(available.terms);
    });

    it('passes the displayed revision to the claim when a subsequent offer read has changed', async () => {
        vi.mocked(offerFor).mockResolvedValue({
            revision: 2, terms: { kind: 'plan' }, listed: true, externalCostNote: null,
        } as Awaited<ReturnType<typeof offerFor>>);
        vi.mocked(shopPlugin).mockResolvedValue({ inLibrary: false, action: 'add-to-library' } as Awaited<ReturnType<typeof shopPlugin>>);
        vi.mocked(getPlugin).mockRejectedValue(new Error('Terms changed'));
        const request = { requestId: randomUUID(), review: { offerRevision: 1, packageDigest } };
        await expect(setUpTemplatePlugin(event, session, id, request)).rejects.toThrow('Terms changed');
        expect(getPlugin).toHaveBeenCalledWith(event, expect.anything(), id, expect.objectContaining({ offerRevision: 1 }));
    });
});
