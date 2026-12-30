import { afterEach, expect, it, vi } from 'vitest';
import { decideToolActions, planToolDecision, rankRoutingActions, routingLookupResult, summarizeRoutingAction } from '../tool-routing';
import { images } from '../../or-media/__tests__/fixtures';
import { videos } from '../../or-media/__tests__/fixtures';
import { decideSystemPrompt } from '../prompt-routing';

afterEach(() => vi.unstubAllGlobals());

it.each([images, videos])('includes the $kind prompt limit in abbreviated tool hints', plugin => {
    const action = { ...plugin.tool, category: 'Media', label: plugin.label };
    expect(summarizeRoutingAction(action).signature).toContain('prompt: string /* max 4000 chars */');
    const result = JSON.parse(routingLookupResult({ action: 'find', query: action.name }, [action]));
    expect(result.actions[0].signature).toContain('max 4000 chars');
});

it('skips filler but preserves operation verbs', () => {
    const verbs = 'read create update edit search find list open show switch change set check compare delete send append summarize'.split(' ');
    const actions = verbs.map(name => ({ name, label: name, category: 'files', description: 'Give one simple answer' }));
    expect(rankRoutingActions(actions, 'Just give one simple answer')).toEqual([]);
    actions.forEach(action => expect(rankRoutingActions(actions, 'please ' + action.name)).toEqual([action]));
});

it('ignores conversational work while retaining workspace and connector matches', () => {
    const actions = ['workspace', 'docs', 'files', 'projects', 'history', 'theme', 'activity', 'connectors']
        .map(name => ({ name, label: name, category: 'Tools',
            description: name === 'activity' ? 'Inspect ongoing and recent work across connected sources.' : '' }));
    expect(rankRoutingActions(actions, 'Explain how TCP congestion control works.')).toEqual([]);
    for (const action of actions)
        expect(rankRoutingActions(actions, 'How does ' + action.name + ' work?')).toEqual([action]);
});

it('uses the previous reply to plan short follow-ups', () => {
    const actions = [['save_document', 'Save a new document.'], ['set_theme', 'Switch the app to dark mode.']].map(([name, description]) =>
        ({ name: name!, label: name!, category: 'Tools', description: description!, parameters: { type: 'object' as const, properties: {} } }));
    const offer = 'Dark mode is mentioned here. ' + 'Filler sentence. '.repeat(60) + 'Want me to save this as a new document?';
    expect(planToolDecision(actions, 'Yes please.')).toBeUndefined();
    const plan = planToolDecision(actions, 'Yes please.', [], offer)!;
    // Only the closing offer picks actions, and the excerpt stays bounded.
    expect(plan.actions.map(action => action.name)).toEqual(['save_document']);
    expect(plan.state.previousReply).toHaveLength(603);
    expect(plan.state.previousReply).toMatch(/^Dark mode.*new document\?$/s);
    // A request that matches by itself is ranked by itself.
    expect(planToolDecision(actions, 'Switch to dark mode.', [], offer)!.actions.map(action => action.name)).toEqual(['set_theme']);
    expect(planToolDecision(actions, 'Switch to dark mode.', [], ' ')!.state).not.toHaveProperty('previousReply');
    expect(planToolDecision(actions, '', [], offer)).toBeUndefined();
});

const options = { fastModel: 'vendor/model', decisionModel: '~typesafe/jev-latest', apiKey: 'fixture',
    baseUrl: 'https://router.test/api/v1', signal: new AbortController().signal };

it('keeps a secondary action at 5% and excludes unrelated actions', async () => {
    const fetcher = vi.fn(async () => Response.json({ model: 'typesafe/jev-1.14-20261014',
        answers: { connector: { type: 'choice', choice: 'action_0', probabilities: { action_0: .95, action_1: .05, action_2: 0 } } },
        usage: { input_tokens: 10, output_tokens: 0 } }));
    vi.stubGlobal('fetch', fetcher);
    expect(await decideToolActions({ actions: ['read', 'send', 'delete'], request: 'read then send', recentRequests: [] }, options))
        .toEqual({ selected: [0, 1], noTool: false });
    expect(fetcher).toHaveBeenCalledWith('https://router.test/api/alpha/decisions', expect.objectContaining({
        method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json',
            'HTTP-Referer': 'https://or3.chat', 'X-Title': 'or3.chat' },
    }));
});

it('checks cancellation after prompt authorization and before dispatch', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(decideSystemPrompt({ request: 'hi', prompts: [], defaultPrompt: null, masterPrompt: '' },
        { ...options, signal: controller.signal, beforeDispatch: async () => controller.abort() }))
        .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).not.toHaveBeenCalled();
});

it('preserves late instructions and directs oversized descriptions to describe', () => {
    const action = { name: 'sample', label: 'Example', category: 'Widgets',
        parameters: { type: 'object' as const, properties: {} },
        description: 'Example '.repeat(90) + 'Ask for consent before sharing.' };
    expect(summarizeRoutingAction(action).description).toBe(action.description);
    expect(JSON.parse(routingLookupResult({ action: 'find', query: 'sample' }, [action])).actions[0].description).toBe(action.description);
    action.description = 'Example '.repeat(700) + 'Never share private data.';
    expect(summarizeRoutingAction(action).description).toMatch(/omitted.*describe/);
    expect(JSON.parse(routingLookupResult({ action: 'describe', name: 'sample' }, [action])).actions[0].description).toBe(action.description);
});

it('does not loop back to describe when the schema alone exceeds the model budget', () => {
    const action = { name: 'oversized', category: 'Tools', label: 'Example',
        description: 'x'.repeat(5000) + ' Require consent.',
        parameters: { type: 'object' as const, properties: { data: { type: 'string', description: 'x'.repeat(140000) } } } };
    const describe = () => routingLookupResult({ action: 'describe', name: action.name }, [action]);
    const result = JSON.parse(describe());
    expect(result.actions[0].description).toBe(action.description);
    expect(result.actions[0].parameters).toBeUndefined();
    expect(result.notice).toContain('signature');
    action.description = '🚀'.repeat(40000);
    expect(JSON.parse(describe())).toMatchObject({ actions: [], notice: expect.stringContaining('Skip') });
});
