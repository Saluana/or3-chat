/**
 * Ordinary chat text must never resolve an approval or run a native command,
 * whatever the connected account is allowed to do. There is deliberately no
 * "is admin" input. Mirrored in packages/openclaw-or3/src/channel-contract.js;
 * the parity test keeps the two identical.
 *
 * The rules follow OpenClaw's parser, which is wider than "starts with a slash":
 * `approve <id> allow-always` works without one, directives such as `/elevated`
 * apply from the middle of a sentence, and a leading `!` runs a host shell.
 */
export type ChannelTextCategory = 'approval' | 'admin' | 'shell' | 'directive' | 'command'

export type ChannelTextGuardResult =
  | { allowed: true }
  | {
      allowed: false
      code: 'privileged_command_blocked'
      category: ChannelTextCategory
      /** The matched command word only, never the rest of the private message. */
      command: string
      message: string
      remediation: string
    }

const DECISIONS = new Set(['allow', 'once', 'allow-once', 'allowonce', 'always', 'allow-always', 'allowalways', 'deny', 'reject', 'block'])
const APPROVAL_NAME = /^(?:approve.*|approvals|exec-approv.*|allow(?:-.*)?|deny)$/
const ADMIN_NAMES = 'config|gateway|plugins|plugin|restart|update|elevate|reset-auth|mcp|debug|allowlist|bash|login|pair|acp|send'
const ADMIN_NAME = new RegExp(`^(?:${ADMIN_NAMES}|elevated|elev|exec|reset|new)$`)
const ADMIN_LINE = new RegExp(`^[ \\t]*/(${ADMIN_NAMES})(?=$|[\\s:@])`, 'im')
const APPROVAL_ANYWHERE = /(?<![^\s"'`([{<>*_~])\/(approve(?:-always|-once|-all)?|approvals|exec-approve|exec-approvals|allow-always|allow-once|deny|reset-auth|elevate)(?=$|[\s:@.,;!?)\]}"'`*_~>])/i
/** Same boundaries OpenClaw uses to lift directives and shortcuts out of prose. */
const INLINE_DIRECTIVE = /(?<!\S)\/(elevated|elev|exec|model|models|queue|thinking|think|t|verbose|v|trace|fast|reasoning|reason|help|commands|status|whoami|id)(?=$|\s|:)/i
const STANDALONE_PERMISSION = /^(?:approve|(?:allow|approve)[\s_-]*(?:once|always|all)|always[\s_-]*(?:allow|approve))$/

const APPROVAL_MESSAGE = 'Approvals cannot be typed into chat. Nothing was sent.'
const APPROVAL_FIX = 'Use the approval card shown with the request on a trusted screen.'
const COMMAND_MESSAGE = 'Agent commands and settings cannot be sent from chat. Nothing was sent.'
const COMMAND_FIX = 'Rephrase without the command, or manage this on the computer running your agent. Approvals use the trusted inline approval card.'

function blocked(category: ChannelTextCategory, command: string): ChannelTextGuardResult {
  const approval = category === 'approval'
  return {
    allowed: false,
    code: 'privileged_command_blocked',
    category,
    command: command.slice(0, 32),
    message: approval ? APPROVAL_MESSAGE : COMMAND_MESSAGE,
    remediation: approval ? APPROVAL_FIX : COMMAND_FIX,
  }
}

export function guardOutboundChannelText(text: string): ChannelTextGuardResult {
  // Destinations strip invisible characters and may fold compatibility forms.
  const normalized = text.normalize('NFKC').replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, '')
  const trimmed = normalized.trim()
  if (trimmed.startsWith('!')) return blocked('shell', '!')

  // A leading /word is a command, including unknown skill and plugin commands.
  // A second slash makes it a file path, which no command name can contain.
  const leading = /^\/([^\s/:]+)(\/?)/.exec(trimmed)
  if (leading && !leading[2]) {
    const name = leading[1]!.toLowerCase().split('@')[0]!
    const category = APPROVAL_NAME.test(name) ? 'approval' : ADMIN_NAME.test(name) ? 'admin' : 'command'
    return blocked(category, `/${name}`)
  }

  const words = trimmed.toLowerCase().split(/\s+/)
  if (words[0] === 'approve' && (DECISIONS.has(words[1] ?? '') || DECISIONS.has(words[2] ?? ''))) {
    return blocked('approval', 'approve')
  }
  const bare = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+$/u, '')
  if (STANDALONE_PERMISSION.test(bare) || /^exec[\s_-]*approve\b/.test(bare)) return blocked('approval', 'approve')

  const approval = APPROVAL_ANYWHERE.exec(normalized)
  if (approval) {
    const name = approval[1]!.toLowerCase()
    return blocked(APPROVAL_NAME.test(name) ? 'approval' : 'admin', `/${name}`)
  }
  const admin = ADMIN_LINE.exec(normalized)
  if (admin) return blocked('admin', `/${admin[1]!.toLowerCase()}`)
  const directive = INLINE_DIRECTIVE.exec(normalized)
  if (directive) return blocked('directive', `/${directive[1]!.toLowerCase()}`)
  return { allowed: true }
}
