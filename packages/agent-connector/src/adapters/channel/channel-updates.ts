import { isAgentUsage, isIdentifier, isRecord, type AgentModelCatalog } from '../../contracts/index.ts'
import { oneLine } from '../acp/permissions.ts'
import { createRedactor } from '../acp/redact.ts'
import { channelRecord, ChannelError, guardOutboundChannelText } from './channel-contract.ts'

const redact = createRedactor()
function invalid(): never {
  throw new ChannelError('invalid_request', 'Invalid channel response')
}
function label(value: unknown, max = 200) {
  if (typeof value !== 'string' || value.length > 8_000) invalid()
  return oneLine(redact(value), max)
}
function id(value: unknown) {
  if (!isIdentifier(value) || /[\s\p{Cc}\p{Cf}]/u.test(value)) invalid()
  return value
}

/** Never pass arbitrary plugin settings, permission modes or fork controls to the browser. */
export function parseChannelCatalog(value: unknown): AgentModelCatalog {
  const input = channelRecord(value, ['models', 'currentModelId', 'effort', 'commands'], 'settings')
  const options = (list: unknown, models: boolean) => {
    if (!Array.isArray(list) || list.length > (models ? 500 : 100)) invalid()
    const seen = new Set<string>()
    return list.map((item) => {
      const row = channelRecord(item, models ? ['id', 'label', 'group'] : ['id', 'label'], 'option')
      const key = id(row.id)
      const name = label(row.label)
      if (!name || seen.has(key)) invalid()
      seen.add(key)
      return { id: key, label: name, ...(row.group !== undefined && { group: label(row.group) }) }
    })
  }
  if (!Array.isArray(input.commands) || input.commands.length > 500) invalid()
  const catalog: AgentModelCatalog = {
    models: options(input.models, true),
    commands: input.commands.flatMap((item) => {
      const row = channelRecord(item, ['name', 'description', 'hint'], 'command')
      const { name } = row
      // One oddly named skill must not hide the models and every other command.
      if (typeof name !== 'string' || !/^[\w.-]{1,128}$/.test(name) || !guardOutboundChannelText('/' + name).allowed) return []
      return { name, description: label(row.description, 512), ...(row.hint !== undefined && { hint: label(row.hint) }) }
    }),
  }
  if (input.currentModelId !== undefined) catalog.currentModelId = id(input.currentModelId)
  if (input.effort !== undefined) {
    const effort = channelRecord(input.effort, ['current', 'options'], 'effort')
    catalog.effort = { options: options(effort.options, false) }
    if (effort.current !== undefined) catalog.effort.current = id(effort.current)
  }
  return catalog
}

const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0

/** Construct only the four permitted journal payloads. Routing always comes from the local turn. */
function liveEvent(item: unknown) {
  if (!isRecord(item) || !integer(item.seq) || !item.seq || !integer(item.at)) invalid()
  const base = { seq: item.seq, timestamp: item.at }
  switch (item.type) {
    case 'text':
    case 'thinking': {
      if (typeof item.delta !== 'string' || item.delta.length > 512 * 1024) invalid()
      return item.type === 'text'
        ? { ...base, type: 'message.delta', role: 'assistant', delta: item.delta } as const
        : { ...base, type: 'reasoning.delta', delta: redact(item.delta) } as const
    }
    case 'tool': {
      const { status } = item
      if (status !== 'running' && status !== 'completed' && status !== 'failed') invalid()
      return {
        ...base, type: 'tool.activity', toolCallId: id(item.id), toolName: label(item.name, 64) || 'tool',
        summary: label(item.title), status,
      } as const
    }
    case 'usage':
      if (!isAgentUsage(item)) invalid()
      return { ...base, type: 'session.info', usage: { used: item.used, size: item.size } } as const
    default: invalid()
  }
}

export function parseChannelEvents(value: unknown, after: number) {
  if (!isRecord(value) || !Array.isArray(value.events) || value.events.length > 5000 ||
      !integer(value.seq) || typeof value.known !== 'boolean' || typeof value.done !== 'boolean') invalid()
  const events = value.events.map(liveEvent).filter((event) => event.seq > after)
  let last = after
  for (const event of events) {
    if (event.seq <= last || event.seq > value.seq) invalid()
    last = event.seq
  }
  if (value.known && value.seq > last) invalid()
  return { events, seq: last, known: value.known, done: value.done }
}
