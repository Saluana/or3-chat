/** Task 1.3: two scheduled reports, two chats, one owner, one assistant. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorld, NORTH, PINE, QUESTION, oldestInvoice } from './harness.ts'

const NORTH_REPORT = 'North Beach briefing: open invoices #NB-1042 from Jan 3 and #NB-1077 from Jan 20.'
const PINE_REPORT = 'Pine Street briefing: open invoices #PS-8811 from Feb 19 and #PS-8830 from Mar 2.'

test('each chat keeps its own oldest invoice through a lost ack, restart and replay', async (t) => {
  const world = await createWorld()
  t.after(() => world.dispose())
  await world.connect()

  // No browser is involved anywhere below: the connector alone receives these.
  const north = await world.briefing(NORTH, NORTH_REPORT)
  const pine = await world.briefing(PINE, PINE_REPORT)
  assert.notEqual(north.eventId, pine.eventId, 'same job and minute still give distinct event IDs')

  // Pine Street is stored by the host, but the ack is lost before OpenClaw records it.
  world.lostAcks.add(pine.eventId)
  assert.deepEqual(await world.peer.flush(), { delivered: 1, pending: 1 })
  const northSession = world.events(NORTH)[0]!.sessionKey
  const pineSession = world.events(PINE)[0]!.sessionKey
  assert.notEqual(northSession, pineSession)
  assert.equal(world.events(PINE).length, 1)
  assert.equal(world.openclaw.sessions.get(pineSession), undefined, 'not yet in the transcript')

  // A duplicate delivery of an already stored event.
  const replayed = await world.adapter.bridge.deliverInbound(world.credential.token, world.sent[0])
  assert.equal(replayed.status, 'duplicate')

  await world.restart()
  world.openclaw.onAnswer = (sessionKey, requestId, text) =>
    world.peer.enqueueAnswer({
      eventId: `answer-${requestId}`,
      announce: { channel: 'or3', agentId: 'main', conversationId: sessionKey === pineSession ? PINE : NORTH },
      text,
    })

  // Reverse order, and Pine Street is asked before the queue retries its briefing.
  for (const [conversation, event] of [[PINE, pine], [NORTH, north]] as const) {
    assert.equal(world.events(conversation)[0]!.eventId, event.eventId)
    const reply = await world.reply(conversation, `ask-${conversation}`, event.eventId, QUESTION)
    assert.equal(reply.state, 'accepted')
    assert.equal(reply.consumed, true)
  }
  const pineTranscript = world.openclaw.sessions.get(pineSession)!
  assert.deepEqual(pineTranscript.map((entry) => entry.text), [PINE_REPORT, QUESTION, 'The oldest invoice is #PS-8811.'])

  // Retries the unacknowledged briefing and delivers both answers.
  await world.peer.flush()
  await world.peer.flush()
  assert.deepEqual(world.peer.pending(), [])
  assert.equal(world.sent.filter((event) => event.eventId === pine.eventId).length, 2)

  const answer = (conversation: string) => world.events(conversation)[1]!.content.text
  assert.equal(answer(PINE), 'The oldest invoice is #PS-8811.')
  assert.equal(answer(NORTH), 'The oldest invoice is #NB-1042.')

  const stored = world.persistence.snapshot().events
  assert.equal(stored.length, 4, 'two briefings and two answers, once each')
  assert.equal(new Set(stored.map((event) => event.eventId)).size, 4)
  for (const session of [northSession, pineSession]) {
    const transcript = world.openclaw.sessions.get(session)!
    assert.equal(transcript.filter((entry) => entry.eventId).length, 1, 'briefing recorded once')
  }
  assert.doesNotMatch(JSON.stringify(world.openclaw.sessions.get(northSession)), /PS-/)
  assert.doesNotMatch(JSON.stringify(world.openclaw.sessions.get(pineSession)), /NB-/)

  for (const event of stored) {
    const devices = world.notices.filter((item) => item.notice.eventId === event.eventId).map((item) => item.deviceId)
    assert.deepEqual(devices.sort(), ['laptop', 'phone'], 'one per unmuted device')
  }
  assert.doesNotMatch(JSON.stringify(world.notices), /NB-|PS-|invoice/i, 'notices carry no content')
  assert.ok(world.openclaw.dispatches.every((params) => params.suppressCommandInterpretation === true))

  // Control: had the two chats shared context, Pine Street would get North Beach's answer.
  assert.equal(oldestInvoice([NORTH_REPORT, PINE_REPORT]), 'The oldest invoice is #NB-1042.')
})

test('muting suppresses notifications and never persistence', async (t) => {
  const world = await createWorld({ devices: [{ deviceId: 'phone', muted: true }] })
  t.after(() => world.dispose())
  await world.connect()
  await world.briefing(NORTH, NORTH_REPORT)
  await world.briefing(PINE, PINE_REPORT)
  assert.deepEqual(await world.peer.flush(), { delivered: 2, pending: 0 })
  assert.equal(world.persistence.snapshot().events.length, 2)
  assert.equal(world.notices.length, 0)
})

test('nothing is acknowledged until the host has stored it', async (t) => {
  const world = await createWorld()
  t.after(() => world.dispose())
  await world.connect()
  await world.briefing(NORTH, NORTH_REPORT)

  world.faults.failHostWrite = true
  assert.deepEqual(await world.peer.flush(), { delivered: 0, pending: 1 })
  assert.equal(world.persistence.snapshot().events.length, 0)
  assert.equal(world.notices.length, 0)

  world.faults.failHostWrite = false
  await world.restart()
  assert.deepEqual(await world.peer.flush(), { delivered: 1, pending: 0 })
  assert.equal(world.events(NORTH).length, 1)
  assert.equal(world.notices.length, 2)
})

test('concurrent copies of one event are stored and announced once', async (t) => {
  const world = await createWorld()
  t.after(() => world.dispose())
  await world.connect()
  await world.briefing(NORTH, NORTH_REPORT)
  await world.peer.flush()
  const envelope = { ...world.sent[0]!, eventId: 'burst-1' }
  const acks = await Promise.all(
    Array.from({ length: 5 }, () => world.adapter.bridge.deliverInbound(world.credential.token, envelope)),
  )
  assert.equal(acks.filter((ack) => ack.status === 'persisted').length, 1)
  assert.equal(world.events(NORTH).length, 2)
  assert.equal(world.notices.filter((item) => item.notice.eventId === 'burst-1').length, 2)
})
