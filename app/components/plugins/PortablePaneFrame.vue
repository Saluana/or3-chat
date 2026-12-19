<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from "vue";
import { useRuntimeConfig } from "#imports";
import { joinURL } from "ufo";
import type { PaneMediaEvent, PortablePane } from "@or3/plugin-sdk/ui";
import { getActiveWorkspaceId } from "~/db/client";
import {
  getPortableActivation,
  getPortableClientPause,
  getPortableClientSource,
  invokePortablePaneEvent,
  type PortableUiEventTarget,
} from "~/composables/plugins/portable-client-runtime";
import { createPaneMedia } from "~/composables/plugins/portable-pane-media";
import { createPaneDom } from "~/utils/plugins/pane-dom";
import { readToolCardTheme } from "~/utils/chat/tool-card-theme";

const props = defineProps<{
  pluginId: string;
  node: PortablePane;
  target: PortableUiEventTarget;
  title: string;
}>();
const frame = ref<HTMLIFrameElement>();
const error = ref("");
// Same origin permits only the host to edit the inner DOM. No script can run there.
// The publisher never controls srcdoc, markup, URLs, or the frame's sandbox tokens.
const shell =
  '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;font-family:var(--font-sans,system-ui);color:var(--ui-text);background:var(--ui-bg)}button,input{font:inherit}</style><style id="sheet"></style></head><body></body></html>';
let disposed = false;
let doc: Document | undefined;
let dom: ReturnType<typeof createPaneDom> | undefined;
let observer: MutationObserver | undefined;
let confirmed = false;
const pending = new WeakMap<HTMLInputElement, number>();
const timers = new Map<
  string,
  { timer: ReturnType<typeof setInterval>; busy: boolean }
>();
function assertCurrent(grant?: string) {
  const a = getPortableActivation(props.pluginId);
  const source = getPortableClientSource(props.pluginId);
  if (
    disposed ||
    !source ||
    !a ||
    a.status !== "active" ||
    a.generation !== props.target.generation ||
    a.packageDigest !== props.target.packageDigest ||
    source.descriptor.descriptorKey !== a.descriptorKey ||
    source.workspaceId !== props.target.workspaceId ||
    (getActiveWorkspaceId() ?? "local") !== source.workspaceId ||
    (grant &&
      (!source.descriptor.effectiveGrants.includes(grant) ||
        !a.approvedGrants.includes(grant)))
  )
    throw new Error("Access to this plugin pane changed.");
}
const media = createPaneMedia({
  processorUrl: joinURL(
    useRuntimeConfig().app.baseURL,
    "audio/recorder-processor.js",
  ),
  assertGrant: assertCurrent,
  consumeUserActivation() {
    const allowed = confirmed;
    confirmed = false;
    return allowed;
  },
});
function values() {
  const fields: Record<string, string> = Object.create(null);
  const selections: Record<
    string,
    { start: number | null; end: number | null }
  > = Object.create(null);
  for (const field of doc?.querySelectorAll("input") ?? []) {
    const key = field.name || field.id;
    if (key) {
      fields[key] = field.value;
      selections[key] = {
        start: field.selectionStart,
        end: field.selectionEnd,
      };
    }
  }
  return { fields, selections };
}
async function send(action: string, payload: Record<string, unknown>) {
  assertCurrent();
  await invokePortablePaneEvent(
    props.pluginId,
    { id: props.node.id, action, payload },
    props.target,
  );
}
const prompts: Record<string, string> = {
  "capture.start": "use the microphone",
  "playback.open": "play a saved audio file",
  "capture.download": "download audio",
};
async function runMedia(spec: PaneMediaEvent, trusted: boolean) {
  assertCurrent();
  if (getPortableClientPause(props.pluginId)) return;
  const { fields, selections } = values();
  const payload = { ...spec.payload };
  for (const [key, name] of Object.entries(spec.fields ?? {}))
    payload[key] = fields[name] ?? "";
  const prompt = prompts[spec.action];
  if (prompt) assertCurrent(spec.action.startsWith('playback.') ? 'media.captures.play' : 'media.microphone.record');
  confirmed = Boolean(
    prompt &&
    trusted &&
    window.confirm("Allow " + props.title + " to " + prompt + "?"),
  );
  let operation;
  try {
    operation = media.request(spec.action, payload);
  } finally {
    confirmed = false;
  }
  const result = await operation;
  await send(spec.then, { fields, selections, result });
}
function syncPolls() {
  const wanted = new Set<string>();
  for (const el of doc?.body.querySelectorAll("*") ?? []) {
    const spec = dom?.descriptions.get(el)?.events?.poll;
    if (!spec) continue;
    const key = JSON.stringify(spec);
    wanted.add(key);
    if (timers.has(key)) continue;
    const entry = {
      busy: false,
      timer: setInterval(async () => {
        if (entry.busy || disposed) return;
        entry.busy = true;
        try {
          await runMedia(spec, false);
        } catch (e) {
          report(e);
        } finally {
          entry.busy = false;
        }
      }, spec.intervalMs ?? 500),
    };
    timers.set(key, entry);
  }
  for (const [key, entry] of timers)
    if (!wanted.has(key)) {
      clearInterval(entry.timer);
      timers.delete(key);
    }
}
function report(e: unknown) {
  if (!disposed)
    error.value = e instanceof Error ? e.message : "The pane action failed.";
}
async function interact(event: Event) {
  if (!event.isTrusted || !doc || !dom) return;
  const target = event.target as HTMLElement;
  const field =
    target.tagName === "INPUT" ? (target as HTMLInputElement) : undefined;
  const keyboard = event as KeyboardEvent;
  if (
    event.type === "keydown" &&
    (keyboard.isComposing ||
      keyboard.ctrlKey ||
      keyboard.metaKey ||
      keyboard.altKey)
  )
    return;
  const key = keyboard.key;
  for (
    let el: HTMLElement | null = target;
    el && el !== doc.body;
    el = el.parentElement
  ) {
    const spec = dom.descriptions.get(el)?.events;
    if (!spec) continue;
    const action =
      event.type === "keydown"
        ? spec.keys?.[key]
        : event.type === "input"
          ? spec.input
          : spec.click;
    const mediaEvent = event.type === "click" && spec.media;
    if (!action && !mediaEvent) continue;
    if (event.type === "keydown") event.preventDefault();
    error.value = "";
    const editing = event.type === "input" && field;
    if (editing) pending.set(editing, (pending.get(editing) ?? 0) + 1);
    try {
      if (mediaEvent) await runMedia(mediaEvent, true);
      else if (action)
        await send(action, {
          ...values(),
          ...(field
            ? {
                field: field.name || field.id,
                value: field.value,
                selectionStart: field.selectionStart,
                selectionEnd: field.selectionEnd,
              }
            : {}),
          ...(key ? { key } : {}),
        });
    } catch (e) {
      report(e);
    } finally {
      if (editing) {
        const remaining = (pending.get(editing) ?? 1) - 1;
        pending.set(editing, remaining);
        if (!remaining && !disposed) render();
      }
    }
    return;
  }
}
let themeFrame: number | undefined;
const applied = new Map<string, string>();
function queueTheme() {
  if (themeFrame !== undefined || disposed) return;
  themeFrame = requestAnimationFrame(() => {
    themeFrame = undefined;
    if (!disposed) theme();
  });
}
function theme() {
  if (!doc || !frame.value) return;
  const outer = getComputedStyle(frame.value);
  const snapshot = readToolCardTheme(frame.value);
  const root = doc.documentElement;
  const tokens: Record<string, string> = { ...snapshot.tokens };
  for (const k of [
    "bg",
    "bg-muted",
    "bg-elevated",
    "bg-accented",
    "text",
    "text-muted",
    "text-dimmed",
    "text-highlighted",
    "text-inverted",
    "border",
    "primary",
    "error",
    "success",
    "warning",
  ]) {
    const name = "--ui-" + k;
    tokens[name] = outer.getPropertyValue(name).trim();
  }
  if (root.style.colorScheme !== snapshot.mode) root.style.colorScheme = snapshot.mode;
  root.classList.toggle("dark", snapshot.mode === "dark");
  for (const name of applied.keys()) {
    if (name in tokens) continue;
    root.style.removeProperty(name);
    applied.delete(name);
  }
  for (const [name, value] of Object.entries(tokens)) {
    if (applied.get(name) === value) continue;
    root.style.setProperty(name, value);
    applied.set(name, value);
  }
}
function render() {
  if (!doc || !dom) return;
  const sheet = doc.getElementById("sheet")!;
  const css = props.node.stylesheet ?? "";
  if (sheet.textContent !== css) sheet.textContent = css;
  dom.render(props.node.tree);
  syncPolls();
}
function load() {
  if (disposed || doc) return;
  const inner = frame.value?.contentDocument;
  if (!inner || inner.URL !== "about:srcdoc") return;
  doc = inner;
  dom = createPaneDom(doc, (input) => Boolean(pending.get(input)));
  for (const name of ["click", "keydown", "input"])
    doc.addEventListener(name, interact);
  observer = new MutationObserver(queueTheme);
  const attributeFilter = ["class", "style", "data-theme", "data-color-mode"];
  observer.observe(document.documentElement, { attributeFilter });
  observer.observe(document.body, { attributeFilter });
  theme();
  render();
}
watch(() => props.node, render);
watch(
  () => getPortableClientPause(props.pluginId),
  (paused) => paused && media.finish(),
);
onBeforeUnmount(() => {
  disposed = true;
  for (const entry of timers.values()) clearInterval(entry.timer);
  observer?.disconnect();
  if (themeFrame !== undefined) cancelAnimationFrame(themeFrame);
  media.dispose();
  for (const name of ["click", "keydown", "input"])
    doc?.removeEventListener(name, interact);
});
</script>
<template>
  <iframe
    ref="frame"
    :title="title"
    sandbox="allow-same-origin"
    referrerpolicy="no-referrer"
    :srcdoc="shell"
    style="zoom: calc(1 / var(--app-ui-zoom, 1))"
    class="block w-full min-h-0 flex-1 border-0"
    @load="load"
  />
  <p v-if="error" role="alert" class="text-sm text-(--ui-error)">{{ error }}</p>
</template>
