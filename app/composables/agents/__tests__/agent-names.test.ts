import { describe, expect, it } from 'vitest';
import { addFailure, agentListCopy } from '~~/shared/agents/copy';
import { agentName, agentNames, cardNames } from '~~/shared/agents/names';
import type { DetectedAgentCard } from '~~/shared/agents/types';
import { agentBinding } from './fake-connector';

const card = (agentKey: string, displayName: string, profileId: string, agentName?: string) =>
    ({ agentKey, displayName, profileId, agentName }) as DetectedAgentCard;

describe('agent names', () => {
    it('adds the profile only when the product’s name is all there is', () => {
        expect(agentName(agentBinding())).toBe('Hermes');
        expect(agentName(agentBinding({ profileId: 'work' }))).toBe('Hermes · work');
        expect(agentName(agentBinding({ profileId: 'work', displayName: 'Hermes · work' }))).toBe('Hermes · work');
        expect(agentName(agentBinding({ profileId: 'work', displayName: 'Penny' }))).toBe('Penny');
        expect(agentName(agentBinding({ profileId: undefined }))).toBe('Hermes');
        const claw = (profileId: string) => agentName(agentBinding({ agentKey: 'openclaw', displayName: 'OpenClaw', profileId }));
        expect([claw('default/research'), claw('work/research')]).toEqual(['OpenClaw · research', 'OpenClaw · work · research']);
    });

    it('tells two of the same name apart, whatever they are', () => {
        const claw = (profileId: string) => agentBinding({ agentKey: 'openclaw', displayName: 'Research', profileId });
        expect(agentNames([claw('default'), claw('default/r2'), claw('work/r2'), agentBinding({ displayName: 'Research' }), agentBinding()]))
            .toEqual(['Research · OpenClaw', 'Research · r2', 'Research · work · r2', 'Research · Hermes', 'Hermes']);
    });

    it('names cards as they will be called once added', () => {
        // The product's only agent keeps its name, as before.
        expect(cardNames([card('openclaw', 'OpenClaw', 'default', 'Clawdia')])).toEqual(['OpenClaw']);
        expect(cardNames([
            card('openclaw', 'OpenClaw', 'default'), card('openclaw', 'OpenClaw', 'default/research', 'Research'), card('openclaw', 'OpenClaw', 'default/ops'),
        ])).toEqual(['OpenClaw', 'Research', 'ops']);
        expect(cardNames([card('hermes', 'Hermes', 'default'), card('hermes', 'Hermes', 'work')])).toEqual(['Hermes', 'Hermes · work']);
        // One that is already added is called what its owner calls it.
        expect(cardNames([card('hermes', 'Hermes', 'default'), card('hermes', 'Hermes', 'work')], [undefined, agentBinding({ displayName: 'Penny', profileId: 'work' })]))
            .toEqual(['Hermes', 'Penny']);
    });
});

it('says plainly what the button adds and what went wrong', () => {
    expect([agentListCopy.add(3), agentListCopy.add(1, 'Research'), agentListCopy.add(0)]).toEqual(['Add 3 agents', 'Add Research', 'Add agents']);
    expect(agentListCopy.added(2, 1)).toBe('Added 2 agents. Couldn’t add 1 agent.');
    expect(addFailure({ code: 'agent_offline', error: 'x' })).toBe('It’s offline. Start it, then try again.');
    expect(addFailure({ error: 'Couldn’t add it.' })).toBe('Couldn’t add it.');
});
