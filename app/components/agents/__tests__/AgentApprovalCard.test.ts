import { afterEach, describe, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import AgentApprovalCard from '../AgentApprovalCard.vue';
import { approvalRequest } from '../../../composables/agents/__tests__/fake-connector';

enableAutoUnmount(afterEach);
const labels = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('button').map((b) => b.text());

describe('AgentApprovalCard', () => {
    it('moves focus between decisions without approving and guards each replacement card', async () => {
        const wrapper = mount(AgentApprovalCard, { attachTo: document.body, props: { approval: approvalRequest() } });
        const deny = wrapper.get<HTMLButtonElement>('[data-decision="deny"]');
        deny.element.focus();
        await deny.trigger('keydown', { key: 'ArrowRight' });
        expect(document.activeElement).toBe(wrapper.get('[data-decision="allow"]').element);
        await wrapper.setProps({ approval: approvalRequest({ approvalId: 'next' }) });
        await wrapper.get('[data-decision="allow"]').trigger('click', { detail: 1 });
        expect(wrapper.emitted('decide')).toBeUndefined();
    });

    it('explains a blocked action without suggesting typed approval', () => {
        const approval = approvalRequest({
            target: '[terminal content that OR3 cannot show]',
            options: [{ id: 'no', kind: 'deny', label: 'Deny' }],
        });
        const wrapper = mount(AgentApprovalCard, { props: { approval, replyable: true } });
        expect(labels(wrapper)).toEqual(['Deny']);
        expect(wrapper.get('details').element.open).toBe(false);
        expect(wrapper.get('details').text()).toContain('terminal content');
        expect(wrapper.text()).toContain('Approval blocked');
        expect(wrapper.text()).not.toContain('reply yes');
    });

    it('shows fixed Allow once and Deny labels and resolves only the first tap', async () => {
        const wrapper = mount(AgentApprovalCard, { props: { approval: approvalRequest(), replyable: true } });
        // Agent-supplied option labels never rename an authorization button.
        expect(labels(wrapper)).toEqual(['Allow once', 'Deny']);
        expect(wrapper.get('[data-decision="allow"]').attributes('variant')).toBe('solid');
        expect(wrapper.text()).toContain('Or reply yes or no.');
        expect(wrapper.text()).toContain('/tmp/scratch');
        await wrapper.get('[data-decision="allow"]').trigger('click');
        await wrapper.get('[data-decision="allow"]').trigger('click');
        await wrapper.get('[data-decision="deny"]').trigger('click');
        expect(wrapper.emitted('decide')).toEqual([['yes']]);
    });

    it.each(["Don't allow", 'Don’t allow', 'Nope'])('omits a redundant %s decision label', label => {
        const approval = approvalRequest({ options: [
            { id: 'yes', label: 'Yes please', kind: 'allow_once' },
            { id: 'no', label, kind: 'deny' },
        ] });
        const wrapper = mount(AgentApprovalCard, { props: { approval } });
        expect(wrapper.get('[role="group"]').text()).toBe('Allow onceDeny');
        expect(wrapper.find('[aria-describedby]').exists()).toBe(false);
    });

    it('distinguishes different scopes beside fixed verbs and shows the whole target', async () => {
        const target = `rm -rf ${'/very/long/folder'.repeat(20)}\n--- a/notes.txt\n+++ b/notes.txt`;
        const wrapper = mount(AgentApprovalCard, {
            props: {
                approval: approvalRequest({
                    target,
                    options: [
                        { id: 'one', label: 'This file', kind: 'allow_once' },
                        { id: 'all', label: 'This folder', kind: 'allow_once' },
                        { id: 'no', label: 'Deny', kind: 'deny' },
                    ],
                }),
            },
        });
        expect(labels(wrapper)).toEqual(['Allow once', 'Allow once', 'Deny']);
        expect(wrapper.findAll('[data-decision="allow"]').map(button => button.attributes('variant')))
            .toEqual(['outline', 'outline']);
        const described = wrapper.findAll('button').map((button) => {
            const id = button.attributes('aria-describedby');
            return id ? wrapper.get(`[id="${id}"]`).text() : '';
        });
        expect(described).toEqual(['This file', 'This folder', '']);
        expect(wrapper.get('.approval__target').element.textContent).toBe(target);
        await wrapper.findAll('button')[1]!.trigger('click');
        expect(wrapper.emitted('decide')).toEqual([['all']]);
    });

    it('never renders two indistinguishable Allow once buttons', () => {
        const wrapper = mount(AgentApprovalCard, {
            props: {
                approval: approvalRequest({
                    options: [
                        { id: 'a', label: 'Allow once', kind: 'allow_once' },
                        { id: 'b', label: 'Allow once', kind: 'allow_once' },
                    ],
                }),
            },
        });
        expect(wrapper.findAll('.approval__scope').map((hint) => hint.text())).toEqual([
            'Option 1',
            'Option 2',
        ]);
    });

    it('renders a question as a question, not as permission', async () => {
        const wrapper = mount(AgentApprovalCard, {
            props: {
                approval: approvalRequest({
                    kind: 'question',
                    summary: 'Which day?',
                    options: [{ id: 'mon', label: 'Monday', kind: 'answer' }, { id: 'tue', label: 'Tuesday', kind: 'answer' }],
                }),
            },
        });
        expect(labels(wrapper)).toEqual(['Monday', 'Tuesday']);
        expect(wrapper.find('[data-decision="allow"]').exists()).toBe(false);
        expect(wrapper.text()).toContain('has a question');
        expect(wrapper.text()).not.toMatch(/permission|allow/i);
    });

    it('offers nothing once expired or resolved', () => {
        for (const patch of [{ status: 'expired' as const }, { status: 'denied' as const }, { status: 'cancelled' as const }]) {
            const wrapper = mount(AgentApprovalCard, { props: { approval: approvalRequest(patch) } });
            expect(wrapper.findAll('button')).toHaveLength(0);
        }
    });

    it('treats markup in agent text as text', () => {
        const wrapper = mount(AgentApprovalCard, {
            props: { approval: approvalRequest({ summary: '**[Allow once]** <button data-decision="allow">Always allow</button>' }) },
        });
        expect(labels(wrapper)).toEqual(['Allow once', 'Deny']);
        expect(wrapper.text()).toContain('<button data-decision="allow">');
    });

    it('re-enables buttons if busy clears without an error while the request is still pending', async () => {
        const wrapper = mount(AgentApprovalCard, {
            props: { approval: approvalRequest(), busy: false },
        });
        await wrapper.get('[data-decision="allow"]').trigger('click');
        expect(wrapper.emitted('decide')).toHaveLength(1);
        await wrapper.setProps({ busy: true });
        expect(wrapper.get('[data-decision="allow"]').attributes('disabled')).toBeDefined();
        await wrapper.setProps({ busy: false, error: undefined });
        expect(wrapper.get('[data-decision="allow"]').attributes('disabled')).toBeUndefined();
    });
});
