/**
 * Chat text must never resolve an approval, open a host shell or change how
 * OpenClaw is set up, whatever the connected account is allowed to do. There is
 * deliberately no "is admin" input. Mirrored in
 * packages/openclaw-or3/src/channel-contract.js; the parity test keeps the two
 * identical.
 *
 * This is the first of two checks. The plugin runs a leading command only when
 * OpenClaw lists it and OR3 allows it, and with a permission level that cannot
 * approve or administer. All other text is sent with OpenClaw's command parsing
 * switched off, so a sentence may mention any command.
 */
export type ChannelTextCategory = 'approval' | 'admin' | 'shell'

export type ChannelTextGuardResult =
  | {
      allowed: true
      /** The command this message starts with, lower case and without its slash. */
      command?: string
    }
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
const ADMIN_NAME = /^(?:config|gateway|plugins?|restart|update|elevated?|elev|exec|reset-auth|mcp|debug|allowlist|bash|login|pair|phone|acp|send|openclaw|diagnostics|activation|session|queue|reset|new)$/
const COMMAND_WORD = /(?<!\S)\/[ \t]*([^\s/:@]+)(?=$|[\s:@])/gu
const STANDALONE_PERMISSION = /^(?:approve|(?:allow|approve)[\s_-]*(?:once|always|all)|always[\s_-]*(?:allow|approve))$/

function blocked(category: ChannelTextCategory, command: string): ChannelTextGuardResult {
  const approval = category === 'approval'
  return {
    allowed: false,
    code: 'privileged_command_blocked',
    category,
    command: command.slice(0, 32),
    message: approval
      ? 'Approvals cannot be typed into chat. Nothing was sent.'
      : 'This command cannot be used from chat. Nothing was sent.',
    remediation: approval
      ? 'Use the approval card shown with the request on a trusted screen.'
      : 'Use it on the computer running your agent.',
  }
}

/** Every command word in a message. OpenClaw also reads `/ name`, `/name:` and later ones. */
export function commandWords(text: string): string[] {
  return [...text.matchAll(COMMAND_WORD)].map((match) => match[1]!.toLowerCase())
}

/**
 * Applies to every sender, administrators included. A message that starts with
 * a command comes back with its `command`; anything else is only ever words,
 * because it is sent with OpenClaw's command parsing switched off.
 */
export function guardOutboundChannelText(text: string): ChannelTextGuardResult {
  const normalized = text.normalize('NFKC').replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, '')
  const trimmed = normalized.trim()
  if (trimmed.startsWith('!')) return blocked('shell', '!')

  const leading = /^\/[ \t]*([^\s/:@]+)(?=$|[\s:@])/u.exec(trimmed)
  if (leading) {
    for (const name of commandWords(trimmed)) {
      if (APPROVAL_NAME.test(name)) return blocked('approval', `/${name}`)
      if (ADMIN_NAME.test(name)) return blocked('admin', `/${name}`)
    }
    return { allowed: true, command: leading[1]!.toLowerCase() }
  }

  const words = trimmed.toLowerCase().split(/\s+/)
  if (words[0] === 'approve' && (DECISIONS.has(words[1] ?? '') || DECISIONS.has(words[2] ?? ''))) {
    return blocked('approval', 'approve')
  }
  const bare = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+$/u, '')
  if (STANDALONE_PERMISSION.test(bare) || /^exec[\s_-]*approve\b/.test(bare)) return blocked('approval', 'approve')
  return { allowed: true }
}
