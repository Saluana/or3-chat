/** Who is offered the Agents widget, and what this browser remembers for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';
import { registerAgentsHomeWidget, savedRoom, saveRoom } from '../agentsHomeWidget';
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
