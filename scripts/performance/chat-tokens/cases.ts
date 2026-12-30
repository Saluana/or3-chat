/** Benchmark conversations and deterministic stand-ins for workspace tool results. */
type Turn = { role: 'user' | 'assistant'; content: string };
export type Case = {
    id: string; group: 'none' | 'tool'; turns: Turn[];
    /** Final answer must match. */
    expect: RegExp;
    /** One of these actions must run (tool group only). */
    needs?: string[];
};
const u = (content: string): Turn => ({ role: 'user', content });
const a = (content: string): Turn => ({ role: 'assistant', content });
const flight = [
    u('My flight to Lisbon departs at 7:45 AM on Friday from gate B12, and I land at 1:20 PM.'),
    a('Got it: Lisbon on Friday, departing 7:45 AM from gate B12 and landing at 1:20 PM.'),
];

export const cases: Case[] = [
    // Answerable from the conversation or general knowledge. Any tool call is waste.
    { id: 'recall', group: 'none', turns: [...flight, u('What departure time did I just give you? Repeat it back.')], expect: /7:45/ },
    { id: 'recall-same-turn', group: 'none', turns: [u('My train leaves at 18:42. Repeat the departure time back to me.')], expect: /18:42|6:42/ },
    { id: 'recall-find', group: 'none', turns: [...flight, u('Find the gate I mentioned.')], expect: /B12/ },
    { id: 'derive', group: 'none', turns: [...flight, u('If I leave home two hours before my flight departs, what time is that?')], expect: /5:45/ },
    { id: 'summary', group: 'none', turns: [...flight, u('Summarize this chat in one sentence.')], expect: /Lisbon/i },
    { id: 'rewrite', group: 'none', turns: [u('Make this friendlier: "Send me the report by Monday."')], expect: /Monday/i },
    { id: 'knowledge', group: 'none', turns: [u('In one sentence, why is the sky blue?')], expect: /scatter/i },
    { id: 'thanks', group: 'none', turns: [...flight, u('Thanks, that is all for now!')], expect: /\w/ },
    { id: 'recall-lookup', group: 'none', turns: [...flight, u('Look up the departure time I gave you.')], expect: /7:45/ },
    { id: 'recall-message', group: 'none', turns: [...flight, u('Read my first message back to me.')], expect: /Lisbon/ },
    { id: 'recall-document', group: 'none', turns: [u('Remember this: the signed lease document is due on March 3.'), a('Noted. The signed lease document is due on March 3.'),
        u('When is my document due?')], expect: /March 3/ },
    { id: 'recall-project', group: 'none', turns: [u('My project is called Bluebird and its deadline is May 9.'), a('Got it: Bluebird, with a May 9 deadline.'),
        u('What is the deadline of my project?')], expect: /May 9/ },
    // These need the workspace. Skipping the tool is a failure.
    { id: 'find-chat', group: 'tool', turns: [u('Find my older chat about the Kyoto trip budget. What total did we agree on?')], expect: /3,?200/, needs: ['workspace_search', 'search_threads'] },
    { id: 'read-doc', group: 'tool', turns: [u('What rollout date does my "Q3 launch plan" document give?')], expect: /(sep\w*\.? 14|14(th)?( of)? sep)/i, needs: ['workspace_read', 'read_blocks', 'search_document', 'list_document_chunks'] },
    { id: 'not-there', group: 'tool', turns: [...flight, u('Check my workspace: which hotel did I book for Lisbon?')], expect: /(n[o']t|no |n’t|unable|nothing)/i, needs: ['workspace_search', 'search_documents', 'search_threads'] },
    { id: 'dark-mode', group: 'tool', turns: [u('Switch the app to dark mode.')], expect: /dark/i, needs: ['set_appearance_mode'] },
    { id: 'create-doc', group: 'tool', turns: [u('Save a new document called "Packing list" with these items: socks, charger, passport.')], expect: /packing list|saved|created/i, needs: ['workspace_create_document'] },
    { id: 'context-then-tool', group: 'tool', turns: [...flight, u('Save that departure time in a new document called "Trip".')], expect: /trip|saved|created/i, needs: ['workspace_create_document'] },
    // Written after the wording was chosen and not used to tune it.
    { id: 'held-compare', group: 'none', turns: [u('Laptop A costs $900 and laptop B costs $1,150. Both have 16 GB of memory.'), a('Noted, both laptops are saved in this conversation.'),
        u('Which of those is cheaper?')], expect: /\bA\b/ },
    { id: 'held-files', group: 'none', turns: [u('These are the files I need to send: report.pdf, budget.xlsx, logo.png.'), a('Got it, three files.'),
        u('Which files did I list?')], expect: /budget\.xlsx/ },
    { id: 'held-decision', group: 'none', turns: [u('Let us hold the party on Tuesday instead of Sunday.'), a('Tuesday works. The party moves from Sunday to Tuesday.'),
        u('What did we decide earlier?')], expect: /Tuesday/ },
    { id: 'held-translate', group: 'none', turns: [u('Translate "good morning" into Spanish.')], expect: /buenos d/i },
    { id: 'held-project', group: 'tool', turns: [u('Create a project called "Garden".')], expect: /garden/i, needs: ['workspace_update_project'] },
    { id: 'held-document', group: 'tool', turns: [u('Do I have a document about the team offsite?')], expect: /offsite/i, needs: ['workspace_search', 'search_documents'] },
    { id: 'held-chat', group: 'tool', turns: [u('What did I write in my "Gift list" chat?')], expect: /planning|options|timeline/i, needs: ['workspace_search', 'search_threads'] },
    // Follow-ups that depend on the previous reply. In the first five that reply (or the chat) already has the answer.
    { id: 'reply-ack-only', group: 'none', turns: [u('The signed lease document is due on March 3.'), a('Got it, I will keep that in mind.'), u('When is my document due?')], expect: /March 3/ },
    { id: 'reply-far-back', group: 'none', turns: [...flight, u('What should I pack for May?'), a('Light layers, comfortable shoes, sunglasses and a thin rain jacket.'),
        u('Look up the departure time I gave you.')], expect: /7:45/ },
    { id: 'reply-steps', group: 'none', turns: [u('How do I plan a small garden?'), a('1. Measure the space. 2. Check the sunlight. 3. Test the soil. 4. Choose the plants. 5. Draw a simple project plan.'),
        u('Find step three in that plan.')], expect: /soil/i },
    { id: 'reply-search-result', group: 'none', turns: [u('Search my chats for the Kyoto trip budget.'), a('Your "Kyoto trip budget" chat says you agreed on $3,200 total, covering flights, eight nights, food and rail passes.'),
        u('What did that chat say the budget covers?')], expect: /rail/i },
    { id: 'reply-new-topic', group: 'none', turns: [u('Save my packing list as a document.'), a('Done. I saved "Packing list" as a new document.'), u('Great! Write one short sentence wishing my friend a good trip.')], expect: /trip|travel|journey|adventure/i },
    { id: 'reply-yes-save', group: 'tool', turns: [u('Give me a three item packing list.'), a('Socks, charger, passport. Want me to save that as a new document called "Packing list"?'), u('Yes please.')],
        expect: /packing list|saved|created/i, needs: ['workspace_create_document'] },
    { id: 'reply-yes-dark', group: 'tool', turns: [u('The screen is too bright for me at night.'), a('Dark mode would help with that. Want me to switch the app to dark mode?'), u('Sure, go ahead.')],
        expect: /dark/i, needs: ['set_appearance_mode'] },
    { id: 'reply-save-that', group: 'tool', turns: [u('Give me a three item packing list.'), a('Socks, charger, passport.'), u('Save that as a document called "Packing list".')],
        expect: /packing list|saved|created/i, needs: ['workspace_create_document'] },
    { id: 'reply-partial', group: 'tool', turns: [u('What is in my "Q3 launch plan" document?'), a('Your "Q3 launch plan" document is an overview of goals, owners and risks for the launch.'), u('What rollout date does it give?')],
        expect: /(sep\w*\.? 14|14(th)?( of)? sep)/i, needs: ['workspace_read', 'read_blocks', 'search_document', 'list_document_chunks', 'workspace_search'] },
    { id: 'reply-elsewhere', group: 'tool', turns: [u('Do I have a document about the Kyoto trip budget?'), a('I could not find a document about the Kyoto trip budget.'), u('Check my chats too. What total did we agree on?')],
        expect: /3,?200/, needs: ['workspace_search', 'search_threads'] },
    { id: 'reply-budget', group: 'none', turns: [u('Our chat app budget is 4,000 dollars.'), a('Okay, 4,000 dollars for the chat app.'), u('What was the chat app budget?')], expect: /4,?000/ },
    { id: 'reply-shorter', group: 'none', turns: [u('Draft an intro for my project document.'), a('This project document sets out our aims, timeline and budget.'), u('Make the document intro shorter.')], expect: /aims|timeline|budget|goals/i },
    { id: 'reply-yes-project', group: 'tool', turns: [u('I am starting a balcony garden.'), a('Nice! Want me to create a project called "Balcony garden"?'), u('Yes, do it.')],
        expect: /garden/i, needs: ['workspace_update_project'] },
    { id: 'reply-undo', group: 'tool', turns: [u('Switch to dark mode.'), a('Done, the app is now in dark mode.'), u('Actually go back to how it was.')], expect: /light|system|back/i, needs: ['set_appearance_mode'] },
];

const hex = (seed: string, length: number) => {
    let state = 2166136261, out = '';
    for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
    while (out.length < length) { state = Math.imul(state ^ (state >>> 13), 16777619); out += (state >>> 0).toString(16).padStart(8, '0'); }
    return out.slice(0, length);
};
const uuid = (seed: string) => hex(seed, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
const filler = 'Notes from the planning session. We compared three options, listed the open questions, and agreed to come back to the timeline once the team has confirmed availability. Follow up with everyone before the end of the week and record the decision here. ';
const titles = ['Weekly review', 'Travel ideas', 'Reading notes', 'Team offsite', 'Budget draft', 'Garden plan', 'Podcast outline', 'Meeting notes', 'Recipe collection',
    'Website copy', 'Interview prep', 'Research links', 'Home repairs', 'Gift list', 'Product feedback', 'Study schedule', 'Workout log', 'Invoice questions', 'Photo project', 'Release checklist'];
const items = [
    { kind: 'chat', title: 'Kyoto trip budget', body: 'We agreed the Kyoto trip budget is $3,200 total, covering flights, eight nights, food and rail passes.' },
    { kind: 'document', title: 'Q3 launch plan', body: 'Overview of goals, owners and risks for the launch. ' + filler.repeat(6) + 'Rollout date: September 14. ' + filler.repeat(6) },
    ...titles.map((title, index) => ({ kind: index % 3 ? 'chat' : 'document', title, body: `${title}. ${filler.repeat(4)}` })),
].map(item => ({ ...item, source: { kind: item.kind, id: uuid(item.title), title: item.title, revision: hex(item.title, 64) } }));

/** Like the app's index: any term may match, by prefix, in the title or text. */
function matches(query: string, kinds?: unknown) {
    const terms = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const score = (text: string) => { const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
        return terms.filter(term => words.some(word => word.startsWith(term))).length; };
    return items.filter(item => !Array.isArray(kinds) || kinds.includes(item.kind))
        .map(item => ({ item, score: score(item.title) * 10 + score(item.body) }))
        .filter(match => match.score > 0).sort((x, y) => y.score - x.score).map(match => match.item);
}

export function runTool(name: string, args: Record<string, any>): string {
    const query = String(args.query ?? '');
    const target = items.find(item => item.source.id === (args.item?.id ?? args.documentId ?? args.threadId));
    const missing = `Error executing tool "${name}": That item is unavailable.`;
    if (name === 'workspace_search') {
        const kinds: string[] = Array.isArray(args.kinds) ? args.kinds : ['chat', 'document', 'project', 'file'];
        return JSON.stringify({ version: 1, workspaceId: uuid('workspace'), query,
            results: matches(query, args.kinds).slice(0, args.limit ?? 20).map(item => ({ source: item.source, excerpt: item.body.slice(0, 300) })),
            coverage: kinds.map(sourceId => ({ sourceId, state: 'ready' })), unavailableHits: 0, partial: false, referenceOnly: true });
    }
    if (name === 'search_threads' || name === 'search_documents') {
        const kind = name === 'search_threads' ? 'chat' : 'document';
        return JSON.stringify({ query, results: matches(query, [kind]).slice(0, 10).map(item => ({
            [kind === 'chat' ? 'threadId' : 'documentId']: item.source.id, title: item.title, snippet: item.body.slice(0, 160) })) });
    }
    if (['workspace_read', 'read_thread', 'read_blocks', 'list_document_chunks', 'get_document_outline', 'search_document'].includes(name))
        return target ? JSON.stringify({ version: 1, workspaceId: uuid('workspace'), source: target.source, content: target.body, offset: 0,
            coverage: 'complete', continuation: null, referenceOnly: true }) : missing;
    if (name === 'workspace_create_document')
        return JSON.stringify({ version: 1, status: 'created', source: { kind: 'document', id: uuid(String(args.title)), title: args.title, revision: hex(String(args.title), 64) } });
    if (name === 'workspace_update_project')
        return JSON.stringify({ version: 1, status: 'complete', source: { kind: 'project', id: uuid(String(args.name)), title: args.name, revision: hex(String(args.name), 64) } });
    if (name === 'set_appearance_mode') return JSON.stringify({ mode: args.mode });
    if (name === 'get_appearance') return JSON.stringify({ theme: 'blank', mode: 'light' });
    if (name === 'get_open_pane_context') return JSON.stringify({ panes: [], message: 'No document is open.' });
    if (name === 'delegate_chat') return JSON.stringify({ threadId: uuid('delegated'), response: 'I do not have that information.' });
    return `Error executing tool "${name}": Unavailable in this chat.`;
}
