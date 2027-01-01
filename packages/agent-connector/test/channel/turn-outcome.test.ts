/**
 * How a chat gets unstuck: the shipped connector and OpenClaw plugin over
 * loopback, with only the gateway and the clock faked.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { ConnectorRuntime } from '../../src/runtime/connector-runtime.ts'
import { LoopbackConnectorServer } from '../../src/server/index.ts'
import { JournalStore, SqliteChannelPersistencePort } from '../../src/storage/index.ts'
import { LOCAL_OWNER_ID as owner } from '../../src/trust/index.ts'
import { ChannelTransportError, parseChannelInboundEvent } from '../../src/adapters/channel/index.ts'
import type { AgentBinding } from '../../src/contracts/index.ts'
import { createWorld, NORTH, QUESTION } from './harness.ts'

const plugin: any = await import(new URL('../../../openclaw-or3/src/channel-plugin.js', import.meta.url).href)
const manifest = readFileSync(new URL('../../../openclaw-or3/openclaw.plugin.json', import.meta.url), 'utf8')

async function until(check: () => unknown, what: string) {
  for (const started = Date.now(); Date.now() - started < 5_000; ) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`Timed out waiting for ${what}`)
}

/** `ask` decides how the run of each message ends. */
async function stack(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'or3-outcome-'))
  const stateDir = join(home, '.openclaw')
  const extension = join(stateDir, 'extensions', 'or3-runs')
  mkdirSync(extension, { recursive: true })
  mkdirSync(join(home, 'bin'))
  writeFileSync(join(home, 'bin', 'openclaw'), '#!/bin/sh\n')
  chmodSync(join(home, 'bin', 'openclaw'), 0o755)
  writeFileSync(join(stateDir, 'openclaw.json'), '{"plugins":{"entries":{"or3-runs":{"enabled":true}}}}')
  writeFileSync(join(extension, 'openclaw.plugin.json'), manifest)
  const previousHome = process.env.HOME
  process.env.HOME = home

  // Accepting a message "31 minutes ago" expires its deadline without waiting.
  const realNow = Date.now.bind(Date)
  let skew = 0
  t.mock.method(Date, 'now', () => realNow() + skew)

  const transcripts = new Map<string, Array<Record<string, any>>>()
  let ending: 'silent' | 'deadline' | 'permission' = 'silent'
  const gate: { emit?: (event: string, payload: unknown) => void; decisions: unknown[]; release?: () => void } = { decisions: [] }
  const request = async (method: string, params: any) => {
    if (method === 'agents.list') return { agents: [{ id: 'main' }] }
    if (method === 'sessions.create') return { key: params.key }
    if (method === 'sessions.delete') return {}
    const transcript = transcripts.get(params.sessionKey) ?? []
    if (method === 'chat.inject') {
      const id = `m${transcript.length}`
      transcripts.set(params.sessionKey, [...transcript, { role: 'assistant', content: params.message, __openclaw: { id } }])
      return { messageId: id }
    }
    if (method === 'chat.send') {
      transcripts.set(params.sessionKey, [...transcript, { role: 'user', content: params.message }])
      // The plugin stamps the deadline as soon as this resolves.
      if (ending === 'deadline') skew = -31 * 60_000
      return { runId: params.idempotencyKey }
    }
    if (method === 'agent.wait') {
      skew = 0
      if (ending === 'permission') await new Promise<void>((resolve) => { gate.release = resolve })
      return { status: ending === 'deadline' ? 'timeout' : 'ok' }
    }
    if (method === 'chat.history') return { messages: transcript }
    throw new Error(`unexpected gateway method ${method}`)
  }

  const channel = plugin.createOr3ChannelPlugin({
    agentId: 'main', pluginId: 'or3-runs', request, resolveStateDir: () => stateDir,
    connectApprovals: async ({ onReady, onEvent }: any) => {
      gate.emit = (event, payload) => onEvent({ event, payload })
      setImmediate(onReady)
      return {
        stop() {},
        request: async (method: string, params: unknown) => {
          if (method.endsWith('.list')) return []
          gate.decisions.push(params)
          gate.release?.()
          return { ok: true }
        },
      }
    },
  })
  const stop = new AbortController()
  const account = channel.gateway.startAccount({
    accountId: 'default', account: channel.config.resolveAccount({}), abortSignal: stop.signal,
  })
  const store = new JournalStore({ dataDir: join(home, 'connector'), hostName: 'Test Host' })
  store.setToggles({ userEnabled: true })
  const runtime = new ConnectorRuntime({
    store,
    detection: { homeDir: home, env: {}, pathOverride: join(home, 'bin') },
  })
  const server = new LoopbackConnectorServer({ store, runtime })
  t.after(async () => {
    stop.abort()
    await account
    await server.close()
    store.close()
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  await until(() => existsSync(join(stateDir, 'or3-channel', 'peer.json')), 'the plugin to listen')

  const { origin, launchNonce } = await server.start()
  const login = await fetch(`${origin}/api/local/session/exchange`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ nonce: launchNonce }),
  })
  const { sessionSecret, csrfToken } = (await login.json()) as { sessionSecret: string; csrfToken: string }
  const post = (path: string, body: unknown = {}) =>
    fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: {
        origin, 'content-type': 'application/json', cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        'x-or3-session': sessionSecret, 'x-or3-csrf': csrfToken,
      },
      body: JSON.stringify(body),
    })
  const connected = await post('bindings', { agentKey: 'openclaw' })
  const { binding } = (await connected.json()) as { binding: AgentBinding }
  assert.ok(binding?.id.startsWith('chb_'), `connect failed with ${connected.status}`)

  const queueFile = join(stateDir, 'or3-channel', 'queue.json')
  return {
    channel, store, runtime, binding, post, queueFile, gate,
    sessions: () => [...transcripts.keys()],
    end: (next: typeof ending) => { ending = next },
    queue: () => JSON.parse(readFileSync(queueFile, 'utf8')) as {
      outbound: Array<{ attempts: number }>
      history: Array<{ kind: string }>
    },
  }
}

test('a turn with no text reply completes and one past the deadline turns uncertain', async (t) => {
  const world = await stack(t)
  const { store, post } = world
  await world.channel.outbound.sendText({ to: 'north-beach', text: 'Briefing', deliveryQueueId: 'job-1' })
  await until(() => store.listThreads(owner).length === 1, 'the briefing')
  const thread = store.listThreads(owner)[0]!
  const ask = async (index: number, state: string) => {
    const response = await post(`threads/${thread.id}/messages`, {
      text: QUESTION, idempotencyKey: randomUUID(), hostGeneration: 1, bindingGeneration: 1,
    })
    assert.ok(response.ok, `send ${index} failed with ${response.status}`)
    await until(() => store.listTurns(owner, thread.id)[index]?.state === state, `turn ${index} to be ${state}`)
  }
  await ask(0, 'completed')
  // The chat was not left locked, and the next question is accepted.
  world.end('deadline')
  await ask(1, 'uncertain')
  // Acknowledged answers move out of the queue into delivery history.
  await until(() => world.queue().history.filter((entry) => entry.kind === 'answer').length === 2, 'both notices to be acknowledged')
  assert.deepEqual(world.queue().outbound, [])
})

test('a briefing queued through a long outage goes out as soon as the agent is connected again', async (t) => {
  const world = await stack(t)
  const { store, post, binding } = world
  assert.ok((await post(`bindings/${binding.id}/pause`)).ok)
  await world.channel.outbound.sendText({ to: 'north-beach', text: 'Briefing', deliveryQueueId: 'job-1' })
  await until(() => (world.queue().outbound[0]?.attempts ?? 0) > 0, 'a refused attempt')
  const state = world.queue()
  Object.assign(state.outbound[0]!, { attempts: 9, nextAttemptAt: Date.now() + 293_000 })
  writeFileSync(world.queueFile, JSON.stringify(state))
  assert.equal(store.listThreads(owner).length, 0)

  const started = performance.now()
  assert.ok((await post(`bindings/${binding.id}/resume`)).ok)
  await until(() => store.listThreads(owner).length === 1, 'the queued briefing')
  assert.ok(performance.now() - started < 2_000)
})

test('a permission request of a running reply becomes a card, and only the owner decides it', async (t) => {
  const { store, post, binding, gate, sessions, end } = await stack(t)
  assert.equal(binding.capabilities.approvals, true)
  end('permission')
  const authority = { hostGeneration: 1, bindingGeneration: 1 }
  const { thread } = (await (await post('threads', { bindingId: binding.id, ...authority })).json()) as { thread: { id: string } }
  const pending = () => store.listApprovals(owner, thread.id).filter((item) => item.status === 'pending')
  const ask = (id: string, command: string, sessionKey = sessions().at(-1)!) => gate.emit!('exec.approval.requested', {
    id, createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000, request: { command, cwd: '/work', sessionKey },
  })
  const send = async (index: number) => {
    gate.release = undefined
    assert.ok((await post(`threads/${thread.id}/messages`, { text: 'Tidy up', idempotencyKey: randomUUID(), ...authority })).ok)
    await until(() => gate.release && store.listTurns(owner, thread.id)[index]?.state === 'agent_accepted', 'the agent to start')
  }
  await send(0)
  ask('foreign', 'curl evil', 'agent:main:telegram:direct:1')
  ask('a1', 'rm notes.txt')
  await until(() => pending().length === 1, 'the card')
  const [card] = pending()
  assert.deepEqual([card!.action, card!.target, card!.options.map((option) => option.kind)],
    ['Run a command', 'rm notes.txt\nin /work', ['allow_once', 'deny']])
  const decide = (optionId: string) => post(`approvals/${card!.approvalId}/resolve`, {
    optionId, action: card!.action, target: card!.target, ...authority,
  })
  assert.equal((await decide('allow-always')).ok, false)
  assert.deepEqual(gate.decisions, [])
  assert.ok((await decide('allow-once')).ok)
  assert.deepEqual(gate.decisions, [{ id: 'a1', decision: 'allow-once' }])
  assert.equal(store.getApproval(owner, card!.approvalId).status, 'allowed_once')
  await until(() => store.listTurns(owner, thread.id)[0]?.state === 'completed', 'the reply to finish')

  // Answered in OpenClaw instead, so the card goes away without a second decision.
  await send(1)
  ask('a2', 'rm more.txt')
  await until(() => pending().length === 1, 'the second card')
  gate.emit!('exec.approval.resolved', { id: 'a2' })
  await until(() => pending().length === 0, 'the card to close')
  // Something too long to show in full can only be denied.
  ask('a3', 'x'.repeat(9_000))
  await until(() => pending().length === 1, 'the long card')
  assert.deepEqual(pending()[0]!.options.map((option) => option.kind), ['deny'])
  // Pausing takes the authority away, and refuses what was waiting.
  assert.ok((await post(`bindings/${binding.id}/pause`)).ok)
  await until(() => gate.decisions.length === 2, 'the refusal')
  assert.deepEqual(gate.decisions[1], { id: 'a3', decision: 'deny' })
})

test('the host passes a turn outcome on only with the request it belongs to', async (t) => {
  const world = await createWorld()
  t.after(() => world.dispose())
  await world.connect()
  const briefing = await world.briefing(NORTH, 'Open invoice #NB-1042 from Jan 3.')
  await world.peer.flush()
  await world.reply(NORTH, 'r1', briefing.eventId, QUESTION)
  const base = { ...world.sent[0]!, eventId: 'notice', replyToRequestId: 'r1' }
  assert.throws(() => parseChannelInboundEvent({ ...base, turnOutcome: 'done' }), { code: 'invalid_request' })
  const { replyToRequestId: _request, ...orphan } = base
  assert.throws(() => parseChannelInboundEvent({ ...orphan, turnOutcome: 'outcome_unknown' }), { code: 'invalid_request' })
  await world.adapter.bridge.deliverInbound(world.credential.token, { ...base, turnOutcome: 'outcome_unknown' })
  assert.equal(world.events(NORTH).at(-1)!.turnOutcome, 'outcome_unknown')
})

test('refusals that certainly ran nothing are reported as not dispatched', async (t) => {
  const world = await createWorld()
  t.after(() => world.dispose())
  world.openclaw.transcript.append = async () => {}
  await world.connect()
  const { bindingId } = world.credential
  const briefing = await world.briefing(NORTH, 'Open invoice #NB-1042 from Jan 3.')
  await world.peer.flush()

  const refused = await world.reply(NORTH, 'r-context', briefing.eventId, QUESTION)
  assert.deepEqual([refused.state, refused.dispatched, refused.code], ['rejected', false, 'not_sent'])
  const checked = await world.adapter.reconcileReply(bindingId, 'r-context')
  assert.equal(checked!.dispatched, false)

  const deliver = world.peer.deliverReply
  for (const [requestId, respond, code] of [
    ['r-blocked', async () => ({ status: 'rejected', code: 'privileged_command_blocked' }), 'text_command_blocked'],
    ['r-offline', async () => { throw new ChannelTransportError('connection refused', false) }, 'agent_offline'],
  ] as const) {
    world.peer.deliverReply = respond as typeof deliver
    const result = await world.reply(NORTH, requestId, briefing.eventId, QUESTION)
    assert.deepEqual([result.dispatched, result.code], [false, code])
    assert.ok(result.message)
  }
  // An outcome nobody knows is not a refusal.
  world.peer.deliverReply = async () => { throw new ChannelTransportError('reset', true) }
  assert.equal((await world.reply(NORTH, 'r-lost', briefing.eventId, QUESTION)).dispatched, undefined)

  // Opening a chat sends no message, so a failure there is definitely offline.
  world.peer.resolveSessionKey = async () => { throw new ChannelTransportError('timed out', true) }
  await assert.rejects(world.adapter.openConversation({ bindingId }), { code: 'agent_offline', sent: false })
  world.adapter.bridge.detachReplyPort(bindingId)
  await assert.rejects(world.adapter.openConversation({ bindingId }), { code: 'agent_offline' })
  await world.adapter.flushPeerQueue(bindingId)
})
