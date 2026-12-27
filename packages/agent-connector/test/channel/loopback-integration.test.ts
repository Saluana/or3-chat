/**
 * The shipped pieces joined the way they run: connector server and runtime,
 * encrypted SQLite persistence, `createLocalChannelPeer`, and the OpenClaw
 * plugin's channel account, talking over loopback HTTP in both directions.
 * Only OpenClaw's gateway is a fake.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createLocalChannelPeer } from '../../src/adapters/channel/index.ts'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ConnectorRuntime } from '../../src/runtime/connector-runtime.ts'
import { LoopbackConnectorServer } from '../../src/server/index.ts'
import { JournalStore, SqliteChannelPersistencePort } from '../../src/storage/index.ts'
import { LOCAL_OWNER_ID as owner } from '../../src/trust/index.ts'
import type { AgentBinding } from '../../src/contracts/index.ts'
import { oldestInvoice, QUESTION } from './harness.ts'

const plugin: any = await import(new URL('../../../openclaw-or3/src/channel-plugin.js', import.meta.url).href)
const manifest = readFileSync(new URL('../../../openclaw-or3/openclaw.plugin.json', import.meta.url), 'utf8')

const NORTH_REPORT = 'North Beach briefing: open invoices #NB-1042 from Jan 3 and #NB-1077 from Jan 20.'
const PINE_REPORT = 'Pine Street briefing: open invoices #PS-8811 from Feb 19 and #PS-8830 from Mar 2.'

async function until(check: () => unknown, what: string) {
  for (const started = Date.now(); Date.now() - started < 5_000; ) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`Timed out waiting for ${what}`)
}

/** Sessions, transcripts and a model that only knows what is in its session. */
function fakeGateway() {
  const agents = [{ id: 'main', name: 'Office' }]
  const sessions = new Map<string, Array<Record<string, any>>>()
  const sends: Array<Record<string, any>> = []
  let messages = 0
  const request = async (method: string, params: any) => {
    if (method === 'agents.list') return { agents }
    const transcript = sessions.get(params.sessionKey)
    if (method === 'sessions.create') {
      sessions.set(params.key, sessions.get(params.key) ?? [])
      return { ok: true, key: params.key }
    }
    if (method === 'sessions.delete') return { ok: sessions.delete(params.key) }
    if (method === 'chat.inject') {
      assert.ok(transcript, 'the gateway refuses to inject into a missing session')
      const id = `m${++messages}`
      transcript.push({ role: 'assistant', content: params.message, __openclaw: { id } })
      return { ok: true, messageId: id }
    }
    if (method === 'chat.history') return { messages: transcript ?? [] }
    if (method === 'chat.send') {
      sends.push(params)
      const session = transcript ?? []
      const answer = oldestInvoice(session.filter((entry) => entry.role === 'assistant').map((entry) => entry.content))
      session.push({ role: 'user', content: params.message, idempotencyKey: `${params.idempotencyKey}:user` })
      session.push({ role: 'assistant', content: answer })
      sessions.set(params.sessionKey, session)
      return { runId: params.idempotencyKey, status: 'started' }
    }
    if (method === 'agent.wait') return { status: 'ok' }
    throw new Error(`unexpected gateway method ${method}`)
  }
  return { agents, sessions, sends, request }
}

test('briefings, replies and turn completion cross the loopback link, one chat at a time', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'or3-loopback-'))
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

  const gateway = fakeGateway()
  const channel = plugin.createOr3ChannelPlugin({
    agentId: 'main', pluginId: 'or3-runs', request: gateway.request, resolveStateDir: () => stateDir,
  })
  const stop = new AbortController()
  const account = channel.gateway.startAccount({
    accountId: 'default', account: channel.config.resolveAccount({}), abortSignal: stop.signal,
  })

  const dataDir = join(home, 'connector')
  const store = new JournalStore({ dataDir, hostName: 'Test Host' })
  store.setToggles({ userEnabled: true })
  const notices: unknown[] = []
  const runtime = new ConnectorRuntime({
    store,
    detection: { homeDir: home, env: {}, pathOverride: join(home, 'bin') },
    notifyChannel: async (notice) => { notices.push(notice) },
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
  const post = (path: string, body: unknown) =>
    fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: {
        origin, 'content-type': 'application/json', cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        'x-or3-session': sessionSecret, 'x-or3-csrf': csrfToken,
      },
      body: JSON.stringify(body),
    })

  // Connecting goes through the factory the runtime imports from this adapter.
  const connected = await post('bindings', { agentKey: 'openclaw' })
  const { binding } = (await connected.json()) as { binding: AgentBinding }
  assert.ok(binding?.id.startsWith('chb_'), `connect failed with ${connected.status}`)
  assert.equal(gateway.sessions.size, 0, 'isolation probes leave no sessions behind')

  const queueFile = join(stateDir, 'or3-channel', 'queue.json')
  const queued = () => JSON.parse(readFileSync(queueFile, 'utf8')).outbound as Array<Record<string, any>>
  const persistence = runtime.channelPersistence as SqliteChannelPersistencePort

  // A host that cannot store does not acknowledge.
  const persist = persistence.persistInboundEvent.bind(persistence)
  persistence.persistInboundEvent = async () => { throw new Error('disk full') }
  await channel.outbound.sendText({ to: 'north-beach', text: NORTH_REPORT, deliveryQueueId: 'job-north-1' })
  await until(() => queued()[0]?.attempts > 0, 'a delivery attempt')
  assert.equal(queued()[0]!.status, 'pending')
  assert.equal(store.listThreads(owner).length, 0)
  persistence.persistInboundEvent = persist
  await runtime.reconnectBinding(binding.id)
  await channel.outbound.sendText({ to: 'pine-street', text: PINE_REPORT, deliveryQueueId: 'job-pine-1' })
  // The same delivery retried by OpenClaw is the same message.
  await channel.outbound.sendText({ to: 'pine-street', text: PINE_REPORT, deliveryQueueId: 'job-pine-1' })
  await until(() => queued().length === 0 && store.listThreads(owner).length === 2, 'both briefings')
  await until(async () => (await persistence.listPendingNotifications()).length === 0, 'notifications to drain')
  assert.equal(notices.length, 2)
  assert.doesNotMatch(JSON.stringify(notices), /invoice/i)

  const threadFor = (conversation: string) =>
    store.listThreads(owner).find((thread) => thread.channelConversationId === conversation)!
  const ask = async (conversation: string, turnIndex: number) => {
    const thread = threadFor(conversation)
    const response = await post(`threads/${thread.id}/messages`, {
      text: QUESTION, idempotencyKey: randomUUID(), hostGeneration: 1, bindingGeneration: 1,
    })
    assert.ok(response.ok, `send failed with ${response.status}`)
    await until(() => store.listTurns(owner, thread.id)[turnIndex]?.state === 'completed', `${conversation} to complete`)
    const turn = store.listTurns(owner, thread.id)[turnIndex]!
    const answer = store.listMessages(owner, thread.id).at(-1)!
    assert.equal(answer.replyToRequestId, turn.requestId)
    return answer.content
  }
  assert.equal(await ask('pine-street', 0), 'The oldest invoice is #PS-8811.')
  assert.equal(await ask('north-beach', 0), 'The oldest invoice is #NB-1042.')
  // The follow-up now targets the answer, not the briefing.
  assert.equal(await ask('pine-street', 1), 'The oldest invoice is #PS-8811.')

  assert.equal(store.listThreads(owner).length, 2)
  assert.equal(store.listMessages(owner, threadFor('north-beach').id).filter((m) => m.role === 'assistant').length, 2)
  assert.equal(new Set(gateway.sends.map((params) => params.sessionKey)).size, 2)
  assert.ok(gateway.sends.every((params) => params.suppressCommandInterpretation === true && params.deliver === false))
  const transcripts = [...gateway.sessions.values()].map((entries) => JSON.stringify(entries))
  assert.equal(transcripts.length, 2)
  assert.ok(transcripts.every((entries) => entries.includes('NB-') !== entries.includes('PS-')), 'no shared context')

  // A new agent in the same gateway gets its own credential and can use the same destination name.
  gateway.agents.push({ id: 'research', name: 'Lab' })
  await post('catalog/detect', {})
  const added = await post('bindings', { agentKey: 'openclaw', profileId: 'default/research' })
  const { binding: lab } = (await added.json()) as { binding: AgentBinding }
  assert.equal(lab.displayName, 'Lab')
  await channel.outbound.sendText({ agentId: 'research', to: 'north-beach', text: 'Lab briefing', deliveryQueueId: 'lab-1' })
  await until(() => store.listThreads(owner).length === 3, 'the second agent’s briefing')
  const labThread = store.listThreads(owner).find(t => t.bindingId === lab.id)!
  assert.equal(labThread.channelConversationId, 'north-beach')
  assert.deepEqual(store.listMessages(owner, labThread.id).map(m => m.content), ['Lab briefing'])
  assert.equal(await ask('pine-street', 2), 'The oldest invoice is #PS-8811.')
})

test('describe advertises media and an events read has its own cancellable timeout', async t => {
  const home = mkdtempSync(join(tmpdir(), 'or3-peer-'))
  const directory = join(home, '.openclaw', 'or3-channel')
  mkdirSync(directory, { recursive: true })
  const calls: unknown[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push([req.url, JSON.parse(Buffer.concat(chunks).toString())])
    if (req.url?.endsWith('/describe')) res.end('{}')
    // Leave the long poll open until the connector aborts.
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  writeFileSync(join(directory, 'peer.json'), JSON.stringify({ url, secret: randomUUID() }), { mode: 0o600 })
  const peer = await createLocalChannelPeer('default', url, { homeDir: home, timeoutMs: 100 })
  await peer.describe()
  const controller = new AbortController()
  const input = { bindingId: 'binding', requestId: 'request', after: 3 }
  let ended = false
  const reading = peer.events!(input, controller.signal).finally(() => { ended = true })
  const rejected = assert.rejects(reading, /could not be reached/)
  await until(() => calls.length === 2, 'the events request')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(ended, false)
  controller.abort()
  await rejected
  assert.deepEqual(calls, [
    ['/or3-channel/v1/describe', { callbackOrigin: url, features: ['media'] }],
    ['/or3-channel/v1/events', input],
  ])
})
