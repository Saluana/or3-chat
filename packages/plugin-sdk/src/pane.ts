/** An isolated worker describes its pane. The host creates these elements in a script-disabled frame. */
export const ISOLATED_PANE_FEATURE = "or3-isolated-pane-v1";
export interface PaneMediaEvent {
  action: string;
  then: string;
  payload?: Record<string, string | number | boolean>;
  fields?: Record<string, string>;
  intervalMs?: number;
}
export interface PaneElement {
  tag: string;
  key?: string;
  attrs?: Record<string, string | number | boolean>;
  text?: string;
  children?: readonly PaneElement[];
  events?: {
    click?: string;
    input?: string;
    keys?: Record<string, string>;
    media?: PaneMediaEvent;
    poll?: PaneMediaEvent;
  };
}
export interface PortablePane {
  type: "pane";
  id: string;
  tree: PaneElement;
  stylesheet?: string;
}
const tags = new Set(
  "div main section article aside header footer nav h1 h2 h3 h4 p pre strong em small code span time label input button output ol ul li hr br b i".split(
    " ",
  ),
);
const attrs = new Set(
  "class id title role name type value maxlength placeholder for disabled readonly autocomplete inputmode tabindex hidden style caret select".split(
    " ",
  ),
);
const own = (object: object, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(value) &&
  !["__proto__", "prototype", "constructor"].includes(value);
function reject(): never {
  throw new Error("Invalid isolated pane description.");
}
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) reject();
}
export function parsePortablePane(node: Record<string, unknown>): PortablePane {
  keys(node, ["type", "id", "stylesheet", "tree"]);
  if (
    node.type !== "pane" ||
    !id(node.id) ||
    (node.stylesheet !== undefined &&
      (typeof node.stylesheet !== "string" || node.stylesheet.length > 24576))
  )
    reject();
  let count = 0,
    polls = 0;
  function media(raw: unknown, poll: boolean) {
    if (!record(raw) || !id(raw.action) || !id(raw.then)) reject();
    keys(raw, [
      "action",
      "then",
      "fields",
      "payload",
      ...(poll ? ["intervalMs"] : []),
    ]);
    if (
      poll &&
      (++polls > 2 ||
        !["capture.status", "playback.status"].includes(String(raw.action)) ||
        (raw.intervalMs !== undefined &&
          (typeof raw.intervalMs !== "number" ||
            !Number.isInteger(raw.intervalMs) ||
            raw.intervalMs < 200 ||
            raw.intervalMs > 60000)))
    )
      reject();
    for (const field of ["fields", "payload"]) {
      const map = raw[field];
      if (map === undefined) continue;
      if (!record(map) || Object.keys(map).length > 16) reject();
      for (const [key, value] of Object.entries(map)) {
        if (
          !id(key) ||
          (field === "fields"
            ? !id(value)
            : !["string", "number", "boolean"].includes(typeof value))
        )
          reject();
      }
    }
  }
  function visit(raw: unknown, depth: number) {
    if (
      !record(raw) ||
      ++count > 256 ||
      depth > 10 ||
      typeof raw.tag !== "string" ||
      !tags.has(raw.tag)
    )
      reject();
    keys(raw, ["tag", "key", "attrs", "text", "events", "children"]);
    if (
      raw.key !== undefined &&
      (typeof raw.key !== "string" || raw.key.length > 160)
    )
      reject();
    if (
      raw.text !== undefined &&
      (typeof raw.text !== "string" || raw.text.length > 8192)
    )
      reject();
    if (raw.attrs !== undefined) {
      if (!record(raw.attrs) || Object.keys(raw.attrs).length > 32) reject();
      for (const [k, v] of Object.entries(raw.attrs)) {
        if (
          !(attrs.has(k) || /^(?:aria|data)-[a-z][a-z0-9-]{0,48}$/.test(k)) ||
          !["string", "number", "boolean"].includes(typeof v) ||
          String(v).length > 4096
        )
          reject();
        if (
          k === "type" &&
          !["text", "number", "button", "search"].includes(String(v))
        )
          reject();
      }
    }
    if (raw.events !== undefined) {
      if (!record(raw.events)) reject();
      keys(raw.events, ["click", "input", "keys", "media", "poll"]);
      for (const k of ["click", "input"])
        if (own(raw.events, k) && !id(raw.events[k])) reject();
      if (
        raw.events.keys !== undefined &&
        (!record(raw.events.keys) ||
          Object.keys(raw.events.keys).length > 100 ||
          Object.entries(raw.events.keys).some(
            ([k, v]) => !k || k.length > 32 || !id(v),
          ))
      )
        reject();
      if (raw.events.media !== undefined) media(raw.events.media, false);
      if (raw.events.poll !== undefined) media(raw.events.poll, true);
    }
    if (raw.children !== undefined) {
      if (
        !Array.isArray(raw.children) ||
        raw.text !== undefined ||
        ["input", "br", "hr"].includes(String(raw.tag))
      )
        reject();
      const seen = new Set<string>();
      for (const child of raw.children) {
        visit(child, depth + 1);
        if (child.key !== undefined) {
          if (seen.has(child.key)) reject();
          seen.add(child.key);
        }
      }
    }
  }
  visit(node.tree, 0);
  return node as unknown as PortablePane;
}
