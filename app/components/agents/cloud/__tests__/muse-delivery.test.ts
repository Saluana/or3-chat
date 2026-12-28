import { afterEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { cloudAgentRow } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { backupOnly } from '~/composables/agents/cloud/museDelivery';
import MuseDelivery from '../MuseDelivery.vue';
import CloudCopyField from '../CloudCopyField.vue';

vi.mock('~/composables/agents/cloud/useCloudAgents', () => ({ useCloudAgents: () => ({ load: vi.fn() }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (value: string) => ({ value }) }));
enableAutoUnmount(afterEach);

const url = 'https://example.test/api/mcp?muse-signal=' + 'f'.repeat(32);
const hook = (ready = false) => cloudAgentRow({ provider: 'muse', delivery: { kind: 'hook', ready, url } });
const global = { stubs: { UButton: true, UIcon: true } };

it('adds a backup only by choice and resets the choice when switching inboxes', async () => {
    const wrapper = mount(MuseDelivery, { props: { agent: hook() }, global });
    const prompt = () => wrapper.getComponent(CloudCopyField).props('value');
    expect(prompt()).toContain(url);
    expect(prompt()).not.toContain('backup=1');
    await wrapper.get('input').setValue(true);
    expect(wrapper.text()).toContain('96 checks');
    expect(prompt()).toContain(url + '&backup=1');
    expect(prompt()).toContain('wait 60 seconds');
    await wrapper.setProps({ agent: { ...hook(), id: 'other' } });
    expect(prompt()).not.toContain('backup=1');
});

it('can add a backup separately without replacing a healthy primary hook', () => {
    const wrapper = mount(MuseDelivery, { props: { agent: hook(true) }, global });
    const prompt = wrapper.getComponent(CloudCopyField).props('value');
    expect(prompt).toContain(url + '&backup=1');
    expect(prompt).not.toContain('Set up one persistent Muse hook');
});

it('distinguishes a recent backup from a working hook or an old backup', () => {
    const agent = { ...hook(), lastBackupAt: Date.now() };
    expect(backupOnly(agent)).toBe(true);
    expect(backupOnly({ ...agent, status: 'revoked' })).toBe(false);
    expect(backupOnly({ ...agent, lastBackupAt: Date.now() - 46 * 60_000 })).toBe(false);
    const wrapper = mount(MuseDelivery, { props: { agent }, global });
    expect(wrapper.text()).toContain('Restart automatic replies in Muse.');
    expect(wrapper.text()).toContain('Last checked');
    expect(wrapper.text()).not.toContain('Waiting for Muse');
});
