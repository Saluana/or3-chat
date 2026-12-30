/**
 * Live token benchmark for default chat turns.
 *
 * Uses the app's own routing code, tool definitions and hint format against
 * OpenRouter. Only tool execution is replaced, by the fixtures in cases.ts.
 * catalog.json is a snapshot of the default cloud chat tools from 2026-12-30.
 *
 *   OR3_LIVE_ENV_PATH=/path/.env bun scripts/performance/chat-tokens/bench.ts \
 *     --variants before,shipped --models openai/gpt-6-luna --repeats 3 --out results.jsonl
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { decideToolActions, describeRoutingAction, isRoutableTool, isRoutingDiscovery, parseToolRoutingCall, planToolDecision,
    readDiscoveredToolNames, routingCategory, routingLookupResult, summarizeRoutingAction,
    toolsWithToolRouting, invalidRoutingCall, unknownRoutedAction, TOOL_ROUTING_HINT, TOOL_ROUTING_PREFIX, TOOL_ROUTING_TOOL } from '../../../shared/chat/tool-routing';
import { getAnthropicPromptCacheControl } from '../../../shared/openrouter/request';
import { DEFAULT_FAST_MODEL } from '../../../shared/ai/fast-model';
import { DEFAULT_OPENROUTER_DECISION_MODEL } from '../../../shared/ai/decision-model';
import { cases, runTool, type Case } from './cases';
import { variants, type Variant } from './variants';

const oldHint = TOOL_ROUTING_PREFIX + ' Actions for this turn: ';
const oldDescription = (text: string) => text.slice(text.indexOf('Find, describe, or call'));

const { values: flags } = parseArgs({ options: {
    variants: { type: 'string', default: 'before,shipped' }, models: { type: 'string' }, cases: { type: 'string' },
    repeats: { type: 'string', default: '3' }, concurrency: { type: 'string', default: '8' }, out: { type: 'string', default: 'results.jsonl' },
    /** Stop starting runs once every row in --ledger adds up to this many dollars. */
    budget: { type: 'string', default: '1.6' }, ledger: { type: 'string', default: 'ledger.txt' },
} });
const key = process.env.OPENROUTER_API_KEY || (process.env.OR3_LIVE_ENV_PATH
    && parseEnv(readFileSync(process.env.OR3_LIVE_ENV_PATH, 'utf8')).OPENROUTER_API_KEY);
if (!key) throw new Error('Set OPENROUTER_API_KEY or OR3_LIVE_ENV_PATH.');
const MAX_ROUNDS = 10;
let spent = existsSync(flags.ledger!) ? readFileSync(flags.ledger!, 'utf8').split('\n').reduce((sum, line) => sum + (Number(line) || 0), 0) : 0;
const spend = (cost: number) => { if (cost) { spent += cost; appendFileSync(flags.ledger!, cost + '\n'); } };
const catalog = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'catalog.json'), 'utf8')) as any[];
const describe = (tool: any) => describeRoutingAction(tool, routingCategory(tool.function.name, tool.ui?.category), tool.ui?.label);

async function post(body: object): Promise<any> {
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST', signal: AbortSignal.timeout(180_000),
                headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            const data: any = await response.json();
            if (response.ok && data.choices?.[0] && !data.choices[0].error) return data;
            throw new Error(`${response.status} ${JSON.stringify(data.error ?? data.choices?.[0]?.error ?? data).slice(0, 200)}`);
        } catch (error) {
            if (attempt >= 3) throw error;
            await new Promise(resolve => setTimeout(resolve, 3000 * 2 ** attempt));
        }
    }
}

/** Uses the app's own planner. Variants with the same input share one decision per repeat. */
const decisions = new Map<string, Promise<any>>();
function decide(request: string, reply: string | undefined, repeat: number, tools: any[]) {
    const id = JSON.stringify([repeat, request, reply]);
    let pending = decisions.get(id);
    if (!pending) {
        const plan = planToolDecision(tools.map(describe), request, [], reply);
        const actions = plan?.actions ?? [];
        pending = !plan ? Promise.resolve({ actions, decision: null })
            : decideToolActions(plan.state, { fastModel: DEFAULT_FAST_MODEL, decisionModel: DEFAULT_OPENROUTER_DECISION_MODEL,
                apiKey: key!, baseUrl: undefined, signal: AbortSignal.timeout(20_000) })
                .then(decision => ({ actions, decision }), error => ({ actions, decision: null, error: String(error) }));
        decisions.set(id, pending);
    }
    return pending;
}

async function runCase(test: Case, model: string, name: string, variant: Variant, repeat: number) {
    const routable = catalog.filter(tool => isRoutableTool(tool.function.name));
    const { actions, decision } = await decide(test.turns.at(-1)!.content, variant.reply ? test.turns.at(-2)?.content : undefined, repeat, routable);
    const hinted: any[] = variant.allSchemas ? [] : (decision?.selected ?? []).map((index: number) => actions[index]).filter(Boolean);
    const known = new Set<string>(hinted.map(action => action.name));
    const messages: any[] = test.turns.map(turn => ({ role: turn.role, content: [{ type: 'text', text: turn.content }] }));
    if (hinted.length) messages.at(-1).content.push({ type: 'text',
        text: (variant.oldWording ? oldHint : TOOL_ROUTING_HINT) + JSON.stringify(hinted.map(summarizeRoutingAction)) });
    const tools = (variant.allSchemas ? catalog : toolsWithToolRouting(catalog)).map((tool: any) => ({ type: 'function', function: {
        ...tool.function, ...(variant.oldWording && tool.function.name === TOOL_ROUTING_TOOL ? { description: oldDescription(tool.function.description) } : {}) } }));
    const cacheControl = getAnthropicPromptCacheControl(model);

    const row = { variant: name, model, case: test.id, group: test.group, repeat, rounds: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0, cost: 0,
        calls: [] as string[], bad: [] as string[], hinted: hinted.map(action => action.name), noTool: decision?.noTool === true, served: '', ms: 0, ok: false, answer: '', error: undefined as string | undefined };
    const started = performance.now();
    try {
        for (;;) {
            const data = await post({ model, messages, tools, tool_choice: 'auto',
                ...(cacheControl ? { cache_control: cacheControl } : {}), usage: { include: true } });
            const usage = data.usage ?? {};
            row.rounds++; row.served = data.model;
            row.prompt += usage.prompt_tokens ?? 0; row.completion += usage.completion_tokens ?? 0; row.cost += usage.cost ?? 0; spend(usage.cost ?? 0);
            row.reasoning += usage.completion_tokens_details?.reasoning_tokens ?? 0; row.cached += usage.prompt_tokens_details?.cached_tokens ?? 0;
            const message = data.choices[0].message;
            const calls: any[] = message.tool_calls ?? [];
            if (!calls.length) { row.answer = message.content ?? ''; break; }
            if (row.rounds >= MAX_ROUNDS) { row.error = 'round limit'; break; }
            messages.push({ role: 'assistant', content: [{ type: 'text', text: message.content ?? '' }], tool_calls: calls,
                ...(message.reasoning_details ? { reasoning_details: message.reasoning_details } : {}) });
            for (const call of calls) {
                let result: string;
                if (call.function.name === TOOL_ROUTING_TOOL) {
                    const routed = parseToolRoutingCall(call.function.arguments);
                    if (!routed) { result = invalidRoutingCall; row.calls.push('invalid'); row.bad.push(call.function.arguments.slice(0, 300)); }
                    else if (isRoutingDiscovery(call)) {
                        result = routingLookupResult(routed as any, routable.map(describe));
                        for (const found of readDiscoveredToolNames(result)) known.add(found);
                        row.calls.push(`${routed.action}:${'query' in routed ? routed.query : (routed as any).name}`);
                    } else if (routed.action === 'call' && known.has(routed.name)) {
                        result = runTool(routed.name, routed.arguments); row.calls.push(routed.name);
                    } else { result = unknownRoutedAction; row.calls.push('unknown'); row.bad.push(call.function.arguments.slice(0, 300)); }
                } else {
                    let args = {}; try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* reported below */ }
                    result = runTool(call.function.name, args); row.calls.push(call.function.name);
                }
                messages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: [{ type: 'text', text: result }] });
            }
        }
    } catch (error) { row.error = String(error).slice(0, 300); }
    row.ms = Math.round(performance.now() - started);
    row.ok = !row.error && test.expect.test(row.answer.replace(/\s/g, ' ')) && (!test.needs || test.needs.some(need => row.calls.includes(need)));
    row.answer = row.answer.slice(0, 400);
    appendFileSync(flags.out!, JSON.stringify(row) + '\n');
}

const pick = (value: string | undefined, all: string[]) => value ? value.split(',') : all;
const jobs: Array<() => Promise<void>> = [];
for (let repeat = 0; repeat < Number(flags.repeats); repeat++)
    for (const test of cases.filter(test => pick(flags.cases, cases.map(item => item.id)).includes(test.id)))
        for (const model of pick(flags.models, ['openai/gpt-6-luna', 'anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash', 'moonshotai/kimi-k3.2-flash', 'google/gemini-3.8-flash', 'z-ai/glm-5.3-flash']))
            for (const name of flags.variants!.split(',')) {
                if (!variants[name]) throw new Error('Unknown variant ' + name);
                jobs.push(() => runCase(test, model, name, variants[name]!, repeat));
            }
console.log(jobs.length, 'runs');
await Promise.all(Array.from({ length: Number(flags.concurrency) }, async () => { for (let job; (job = jobs.shift());) {
    if (spent >= Number(flags.budget)) { jobs.length = 0; console.log('Budget reached.'); break; }
    await job();
} }));
console.log(`Spent $${spent.toFixed(4)} in total.`);
