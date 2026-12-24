/**
 * Permission requests reported by the channel plugin. They arrive only over the
 * authenticated loopback link, never as message text, so chat content cannot
 * create one. Like an ACP request, one can be allowed only when shown in full.
 */
import { isRecord } from '../../contracts/index.ts'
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
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt)) return undefined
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
