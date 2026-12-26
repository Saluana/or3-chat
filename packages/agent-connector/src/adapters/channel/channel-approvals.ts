/**
 * Permission requests reported by the channel plugin. They arrive only over the
 * authenticated loopback link, never as message text, so chat content cannot
 * create one. Like an ACP request, one can be allowed only when shown in full.
 */
import { isRecord, type AgentQuestionField, type AgentAnswers } from '../../contracts/index.ts'
import { oneLine, SYNTHETIC_DENY_ID, visibleText } from '../acp/permissions.ts'
import { createRedactor } from '../acp/redact.ts'
import type { PermissionChoice } from '../types.ts'

const MAX_APPROVALS = 20
const MAX_DETAIL = 8_000

export interface ChannelApproval {
  id: string
  action: string
  target: string
  createdAt: number
  expiresAt: number
  options: PermissionChoice[]
  canAllowOnce: boolean
}

function parse(value: unknown): ChannelApproval | undefined {
  if (!isRecord(value)) return undefined
  const { id, title, detail, createdAt, expiresAt, allowOnce } = value
  if (typeof id !== 'string' || !id || id.length > 256) return undefined
  if (typeof title !== 'string' || typeof detail !== 'string') return undefined
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt) ||
      Number(createdAt) < 0 || Number(expiresAt) <= Number(createdAt)) return undefined
  let complete = detail.trim() !== ''
  const redact = createRedactor()
  let target = visibleText(redact(detail, () => { complete = false })).trim()
  if (target.length > MAX_DETAIL) {
    complete = false
    target = `${target.slice(0, MAX_DETAIL)}\n[too long to show in full]`
  }
  const canAllowOnce = allowOnce === true && complete
  return {
    id,
    action: oneLine(redact(title)) || 'The agent wants to do something',
    target: target || 'The agent did not say what this would affect.',
    createdAt: createdAt as number,
    expiresAt: expiresAt as number,
    options: [
      { optionId: 'allow-once', label: 'Allow once', kind: 'allow_once', selectable: canAllowOnce },
      { optionId: SYNTHETIC_DENY_ID, label: 'Deny', kind: 'reject_once', selectable: true },
    ],
    canAllowOnce,
  }
}

export function parseChannelApprovals(value: unknown): ChannelApproval[] {
  return Array.isArray(value) ? value.slice(0, MAX_APPROVALS).flatMap((item) => parse(item) ?? []) : []
}

export interface ChannelQuestion {
  id: string
  createdAt: number
  expiresAt: number
  prompt: string
  form: AgentQuestionField[]
}

const fieldId = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s\p{Cc}\p{Cf}]{1,256}$/u.test(value) && !Object.hasOwn(Object.prototype, value)

function question(item: unknown): ChannelQuestion | undefined {
  if (!isRecord(item) || !fieldId(item.id) || !Array.isArray(item.fields) ||
      !item.fields.length || item.fields.length > 3 || !Number.isSafeInteger(item.createdAt) ||
      !Number.isSafeInteger(item.expiresAt) || Number(item.createdAt) < 0 || Number(item.expiresAt) <= Number(item.createdAt)) return
  const form: AgentQuestionField[] = []
  const redact = createRedactor()
  const ids = new Set<string>()
  for (const field of item.fields) {
    if (!isRecord(field) || !fieldId(field.id) || ids.has(field.id) ||
        typeof field.header !== 'string' || field.header.length > 512 ||
        typeof field.question !== 'string' || !field.question.trim() || field.question.length > 64_000 ||
        typeof field.multiSelect !== 'boolean' || !Array.isArray(field.options) || field.options.length > 100) return
    ids.add(field.id)
    const options: NonNullable<AgentQuestionField['options']> = []
    for (const option of field.options) {
      if (!isRecord(option) || typeof option.label !== 'string' || !option.label.trim() || option.label.length > 512 ||
          (option.description !== undefined && (typeof option.description !== 'string' || option.description.length > MAX_DETAIL))) return
      const label = oneLine(redact(option.label), 256)
      if (options.some(o => o.label === label)) return
      options.push({ value: option.label, label,
        ...(option.description && { description: visibleText(redact(option.description)) }) })
    }
    // The question is the title. Its short header only helps when the question is too long to be one.
    const asked = visibleText(redact(field.question))
    const short = asked.length <= 256 && !asked.trim().includes('\n')
    const label = short ? asked.trim() : oneLine(redact(field.header)) || 'Question'
    const description = short ? undefined : asked
    if (!options.length) {
      form.push({ id: field.id, type: 'text', label, ...(description && { description }), required: true })
      continue
    }
    form.push({ id: field.id, type: field.multiSelect ? 'multiselect' : 'select', label, ...(description && { description }), required: true, options })
    const note = 'note-' + field.id
    if (ids.has(note)) return
    ids.add(note)
    form.push({ id: note, type: 'text', label: 'Your own answer', required: false, noteFor: field.id })
  }
  return { id: item.id, createdAt: Number(item.createdAt), expiresAt: Number(item.expiresAt),
    prompt: item.fields.length === 1 ? form[0].label : 'Questions from OpenClaw', form }
}

export function parseChannelQuestions(value: unknown): ChannelQuestion[] {
  return Array.isArray(value) ? value.slice(0, MAX_APPROVALS).flatMap((item) => question(item) ?? []) : []
}

/** Notes and choices both answer the original field. No decision, command or destination is accepted. */
export function channelAnswers(form: AgentQuestionField[], answers: AgentAnswers) {
  const result: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const field of form) {
    const value = answers[field.id]
    const values = result[field.noteFor ?? field.id] ??= []
    if (typeof value === 'string') values.push(value)
    else if (Array.isArray(value)) values.push(...value)
  }
  return result
}
