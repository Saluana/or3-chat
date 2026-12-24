/**
 * Which OpenClaw commands an OR3 chat may use: the owner's skills, and the
 * built-in commands below. Everything else OpenClaw knows (approvals, shell,
 * setup, other chats, plugin commands) is refused, including new ones.
 */
import { commandWords } from "./channel-contract.js";

const EVERYDAY = [
  "status", "model", "think", "compact", "context", "usage", "fast", "goal", "skill",
  "tools", "learn", "subagents", "agents", "models", "whoami", "help",
];

const plain = (alias) => String(alias).replace(/^\//u, "").toLowerCase();

function hint(args) {
  if (!Array.isArray(args)) return undefined;
  const text = args.map(({ name, required }) => (required ? `<${name}>` : `[${name}]`)).join(" ");
  return text || undefined;
}

export function createCommandPolicy(listed) {
  const allowed = new Map();
  const menu = [];
  for (const command of listed) {
    if (typeof command?.name !== "string") continue;
    const rank = command.source === "native" ? EVERYDAY.indexOf(command.name) : command.source === "skill" ? EVERYDAY.length : -1;
    for (const alias of [command.name, ...(command.textAliases ?? [])].map(plain)) {
      // One name for two commands is allowed only if both are.
      allowed.set(alias, rank >= 0 && allowed.get(alias) !== false);
    }
    if (rank >= 0) menu.push({ rank, name: plain(command.textAliases?.[0] ?? command.name), description: String(command.description ?? "").slice(0, 300), hint: hint(command.args) });
  }
  return {
    menu: menu
      .filter(({ name }) => allowed.get(name))
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
      .map(({ rank: _rank, ...command }) => command),
    /** "run", "refuse", or "text" when OpenClaw has no such command. */
    check(text) {
      const names = commandWords(text.normalize("NFKC").trim());
      if (!allowed.has(names[0])) return "text";
      // Later ones count too: OpenClaw applies several settings from one message.
      return names.every((name) => allowed.get(name) !== false) ? "run" : "refuse";
    },
  };
}
