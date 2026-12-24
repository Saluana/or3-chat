import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import AgentTrustedDevicesPanel from '../AgentTrustedDevicesPanel.vue';

const base = { devices: [], agentName: 'Codex', agentId: 'binding-1', computerName: 'Office Mac' };
const open = (props: Partial<InstanceType<typeof AgentTrustedDevicesPanel>['$props']> = {}) =>
    mount(AgentTrustedDevicesPanel, { props: { ...base, ...props }, global: { stubs: { USwitch: true } } });

describe('AgentTrustedDevicesPanel', () => {
    it('shows one plain row while devices can’t be linked', () => {
        const wrapper = open();
        expect(wrapper.text()).toBe('Link your deviceNot available yet');
        expect(wrapper.find('[data-stop-all]').exists()).toBe(false);
    });

    it('offers the stop button once remote access is on or a device is linked', async () => {
        const on = open({ remoteAvailable: true, remoteEnabled: true });
        await on.get('[data-stop-all]').trigger('click');
        expect(on.emitted('stop-all')).toHaveLength(1);
        const linked = open({ devices: [{
            deviceId: 'phone-1', name: 'My phone', enrolledAt: 1,
            scope: { chat: true, approve: false, admin: false },
        } as never] });
        expect(linked.text()).toContain('My phone');
        expect(linked.find('[data-stop-all]').exists()).toBe(true);
    });

    it('offers linking only after access from other devices is turned on', () => {
        expect(open({ remoteAvailable: true }).find('[data-link-device]').exists()).toBe(false);
        expect(open({ remoteAvailable: true, remoteEnabled: true }).find('[data-link-device]').exists()).toBe(true);
    });
});
