/** Who is offered the Agents widget, and what this browser remembers for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';
import { registerAgentsHomeWidget, savedRoom, saveRoom } from '../agentsHomeWidget';
import { WorkspaceHomeLayoutSchema } from '~~/shared/workspace-chat-home/schema';
import { useChatHomeWidgets } from '~/composables/plugins/useChatHomeWidgets';

const visible = ref(false);
const undecided = ref(false);
const account = ref('alice|team');
const way = vi.hoisted(() => ({ trustedClient: false, clientKind: 'linked' }));
vi.mock('../useAgentAccess', () => ({ useAgentAccess: () => ({ visible: computed(() => visible.value), undecided: computed(() => undecided.value), ...way }) }));
vi.mock('../useAgentSession', () => ({ agentScope: () => account.value }));

let remove = () => {};
const start = () => { remove = registerAgentsHomeWidget(); };
const widget = () => useChatHomeWidgets().value.find(item => item.pluginId === 'or3-agents');

beforeEach(() => {
    localStorage.clear();
    visible.value = undecided.value = false;
    account.value = 'alice|team';
    Object.assign(way, { trustedClient: false, clientKind: 'linked' });
});
afterEach(() => remove());

describe('Single agent', () => {
    it('shares the Agents access gate and is disposed with it', () => {
        const single = () => useChatHomeWidgets().value.find(item => item.pluginId === 'or3-agents' && item.id === 'single-agent');
        start();
        expect(single()).toMatchObject({ label: 'Single agent', preferredColumns: 1, available: false });
        expect(single()?.settings).toBeUndefined();
        visible.value = true;
        expect(single()?.available).toBe(true);
        visible.value = false;
        expect(single()?.available).toBe(false);
        remove();
        expect(single()).toBeUndefined();
    });

    it('accepts only placement information without changing other plugins’ settings', () => {
        const single = { id: 'one', kind: 'widget', pluginId: 'or3-agents', widgetId: 'single-agent' };
        const valid = (patch: object) => WorkspaceHomeLayoutSchema.safeParse({
            version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [{ ...single, ...patch }] }] }],
        }).success;
        expect(valid({})).toBe(true);
        expect(valid({ settings: { agent: 'binding-personal' } })).toBe(false);
        expect(valid({ agentName: 'Private' })).toBe(false);
        expect(valid({ pluginId: 'example', settings: { color: 'green' } })).toBe(true);
    });
});

describe('who has it', () => {
    it('is on offer only while Agents is on, and leaves when it is turned off', async () => {
        start();
        expect(widget()).toMatchObject({ id: 'agents', label: 'Agents', available: false });
        visible.value = true;
        await nextTick();
        expect(widget()?.available).toBe(true);
        saveRoom(3);
        visible.value = false;
        await nextTick();
        expect(widget()?.available).toBe(false);
        expect(savedRoom()).toBe(0);
        remove();
        expect(widget()).toBeUndefined();
    });

    it('is not on offer where a browser has no way to reach agents', () => {
        way.clientKind = 'none';
        visible.value = true;
        start();
        expect(widget()?.available).toBe(false);
    });

    it('keeps its place while settings are read, only for someone who had it here', async () => {
        undecided.value = true;
        start();
        expect(widget()?.available).toBe(false);
        remove();
        saveRoom(2);
        start();
        expect(widget()?.available).toBe(true);
        undecided.value = false;
        await nextTick();
        expect(widget()?.available).toBe(false);
    });
});

describe('the room it remembers', () => {
    it('is a number, for one account and workspace', () => {
        saveRoom(3);
        expect(localStorage.getItem('or3:agents:home-room')).toBe('["alice|team",3]');
        expect(savedRoom()).toBe(3);
        account.value = 'bob|team';
        expect(savedRoom()).toBe(0);
        account.value = 'alice|home';
        expect(savedRoom()).toBe(0);
    });

    it('survives anything unreadable', () => {
        for (const value of ['nope', '3', 'null', '["alice|team","three"]', '["alice|team",1.5]']) {
            localStorage.setItem('or3:agents:home-room', value);
            expect(savedRoom()).toBe(0);
        }
        localStorage.setItem('or3:agents:home-room', '["alice|team",900]');
        expect(savedRoom()).toBe(24);
    });
});
