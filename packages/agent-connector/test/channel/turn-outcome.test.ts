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
  let ending: 'silent' | 'deadline' = 'silent'
  const request = async (method: string, params: any) => {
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
      return { status: ending === 'silent' ? 'ok' : 'timeout' }
    }
    if (method === 'chat.history') return { messages: transcript }
    throw new Error(`unexpected gateway method ${method}`)
  }

  const channel = plugin.createOr3ChannelPlugin({
    agentId: 'main', pluginId: 'or3-runs', request, resolveStateDir: () => stateDir,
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
    channel, store, runtime, binding, post, queueFile,
    end: (next: typeof ending) => { ending = next },
    queued: () => JSON.parse(readFileSync(queueFile, 'utf8')).outbound as Array<Record<string, any>>,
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
  await until(() => world.queued().every((entry) => entry.status === 'delivered'), 'both notices to be acknowledged')
})

test('a briefing queued through a long outage goes out as soon as the agent is connected again', async (t) => {
  const world = await stack(t)
  const { store, post, binding } = world
  assert.ok((await post(`bindings/${binding.id}/pause`)).ok)
  await world.channel.outbound.sendText({ to: 'north-beach', text: 'Briefing', deliveryQueueId: 'job-1' })
  await until(() => world.queued()[0]?.attempts > 0, 'a refused attempt')
  const state = JSON.parse(readFileSync(world.queueFile, 'utf8'))
  Object.assign(state.outbound[0], { attempts: 9, nextAttemptAt: Date.now() + 293_000 })
  writeFileSync(world.queueFile, JSON.stringify(state))
  assert.equal(store.listThreads(owner).length, 0)

  const started = performance.now()
  assert.ok((await post(`bindings/${binding.id}/resume`)).ok)
  await until(() => store.listThreads(owner).length === 1, 'the queued briefing')
  assert.ok(performance.now() - started < 2_000)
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
