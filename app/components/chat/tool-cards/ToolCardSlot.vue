<script lang="ts">
const themeListeners = new Set<() => void>();
let observer: MutationObserver | undefined;
function observeToolTheme(listener: () => void) {
  themeListeners.add(listener);
  if (!observer) {
    observer = new MutationObserver(() => themeListeners.forEach(refresh => refresh()));
    for (const node of [document.documentElement, document.body]) {
      observer.observe(node, { attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode', 'data-theme-mode'] });
    }
  }
  return () => {
    themeListeners.delete(listener);
    if (!themeListeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}
</script>
<script setup lang="ts">
import {
  ref,
  provide,
  computed,
  watch,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent,
} from "vue";
import type { ToolCardTheme } from "@or3/plugin-sdk/cards";
import { liveQuery, type Subscription } from "dexie";
import { retryLiveQuery } from "~/utils/db/live-query-retry";
import { mediaKindForTool } from "~~/shared/or-media/registry";
import { nudgeWorkspaceSyncPull } from "~/core/sync/pull-nudge";
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from "~/db/client";
import { pluginError, pluginOk, type PluginResult } from "@or3/plugin-sdk";
import type { ToolCardBinding } from "~/composables/chat/tool-cards";
import {
  captureCardChatScope,
  toolCardStartedAt,
  useToolCardChatBridge,
} from "~/composables/chat/tool-card-chat-bridge";
import {
  createToolCardContext,
  reloadCardResultKey,
  type ToolCardMessage,
} from "~/utils/chat/tool-card-context";
import { readToolCardTheme } from "~/utils/chat/tool-card-theme";
import { utf8Bytes, readToolCardStates } from "~~/shared/chat/tool-card-data";
import { matchesToolResultStorage, parseToolResultArtifact, readToolResultStorage } from "~~/shared/chat/tool-result-artifact";
import type { ToolCallInfo } from "~/utils/chat/uiMessages";
import { useHooks } from "~/core/hooks/useHooks";
import ToolCallIndicator from "../ToolCallIndicator.vue";
import { rememberHeight, previousHeight } from "./widget-size";
import ToolCardPageHost from "./ToolCardPageHost.vue";
const ToolCardFrameHost = defineAsyncComponent(
  () => import("./ToolCardFrameHost.vue"),
);
const props = defineProps<{
  binding: ToolCardBinding;
  call: ToolCallInfo;
  message: ToolCardMessage;
}>();
const emit = defineEmits<{ resize: [] }>();
const bridge = useToolCardChatBridge();
provide(toolCardStartedAt, computed(() => props.call.executionReceipt?.startedAt ?? props.call.startedAt));
// A cold pane may acquire its thread after mount. Never transfer an existing
// card's write authority to another pane thread or workspace.
const scope = captureCardChatScope(bridge?.threadId.value || null);
const sourceThreadId = computed(() => props.message.sourceThreadId || bridge?.threadId.value || null);
if (bridge && !scope.threadId) watch(bridge.threadId, id => {
  if (id && !scope.threadId) scope.threadId = id;
}, { flush: "sync" });
const actionScope = () => ({ ...scope, sourceThreadId: sourceThreadId.value });
const root = ref<HTMLElement>();
const CARD_PRELOAD_PX = 600;
// Internal widget cards have their own visibility and frame budget. Start
// resolving their saved result without another IntersectionObserver round.
const widget = props.binding.ownerPluginId === null && props.binding.source.kind === "page" &&
  ["create_home_widget", "update_home_widget"].includes(props.call.name);
const media = props.binding.ownerPluginId === null && props.binding.source.kind === "page" &&
  mediaKindForTool(props.call.name) !== undefined;
const near = ref(widget || media);
const mountMs = ref<number>();
let mountStarted = near.value ? performance.now() : 0;
const heightKey = computed(() => props.call.id
  ? JSON.stringify([scope.generation, sourceThreadId.value, props.message.id, props.call.id])
  : undefined);
let lastBox: { key: string; width: number; height: number } | undefined;
const reservedHeight = ref<number>();
// Other cards have no ready marker. Hold their previous height while they
// mount and their first content arrives, then let the content decide.
const CARD_SETTLE_MS = 600;
const settling = ref(true);
let settleTimer: ReturnType<typeof setTimeout> | undefined;
const reserved = computed(() => {
  if (failure.value || !reservedHeight.value) return undefined;
  if (widget) return "widget";
  if (media) return props.call.status === "complete" ? "media" : undefined;
  return settling.value ? "card" : undefined;
});
const visible = ref(false);
const failure = ref("");
const theme = ref<ToolCardTheme>({ mode: "light", tokens: {} });
const label = computed(
  () => props.binding.label || props.call.label || props.call.name,
);
const hooks = useHooks();
let reported = false;
function report(event: "mounted" | "failed", code?: string) {
  if (event === "mounted") {
    mountMs.value = Math.round((performance.now() - mountStarted) * 100) / 100;
    if (!widget && !media) settleTimer = setTimeout(() => { settling.value = false; }, CARD_SETTLE_MS);
  }
  const payload = {
    pluginId: props.binding.ownerPluginId,
    tool: props.call.name,
    callId: props.call.id ?? "",
    runtime:
      props.binding.source.kind === "page"
        ? ("page" as const)
        : ("frame" as const),
    ...(code ? { code } : {}),
  };
  void hooks
    .doAction(
      event === "mounted"
        ? "ui.chat.tool-card:action:mounted"
        : "ui.chat.tool-card:action:failed",
      payload,
    )
    .catch(() => {});
}
function fail(code: string) {
  if (reported) return;
  reported = true;
  failure.value = code;
  stopLiveResources();
  live.dispose();
  console.warn(
    "[tool-card]",
    props.binding.ownerPluginId ?? "source",
    props.call.name,
    code,
  );
  report("failed", code);
}
const activated = () => navigator.userActivation?.isActive === true;
async function send(
  text: string,
  activation = activated(),
): Promise<PluginResult<void>> {
  let refused: PluginResult<void> | undefined;
  if (!bridge)
    refused = pluginError("unsupported", "This card is outside a chat pane");
  else if (!activation)
    refused = pluginError("permission-denied", "A user gesture is required", {
      details: { reason: "no-user-activation" },
    });
  else if (!visible.value)
    refused = pluginError("permission-denied", "Card must be visible", {
      details: { reason: "not-visible" },
    });
  else if (typeof text !== "string" || !text.trim() || utf8Bytes(text) > 8192)
    refused = pluginError(
      "invalid-input",
      "Send text must be nonempty and within 8 KiB",
    );
  else if (!bridge.canSend(props.message.id + ":" + props.call.id))
    refused = pluginError(
      "quota-exceeded",
      "Wait three seconds before sending again",
      { retryable: true },
    );
  else if (bridge.busy.value)
    refused = pluginError("conflict", "Chat is busy", {
      retryable: true,
      details: { reason: "chat-busy" },
    });
  else if (!bridge.reserveSend(props.message.id + ":" + props.call.id))
    refused = pluginError(
      "quota-exceeded",
      "Wait three seconds before sending again",
      { retryable: true },
    );
  if (refused) {
    console.info(
      "[tool-card]",
      props.binding.ownerPluginId ?? "source",
      props.call.name,
      refused.ok ? "" : refused.error.code,
    );
    return refused;
  }
  return bridge!.send(
    text,
    {
      plugin_id: props.binding.ownerPluginId,
      tool: props.call.name,
      call_id: props.call.id ?? "",
      message_id: props.message.id,
      label: label.value,
    },
    actionScope(),
  );
}
async function openLink(
  url: string,
  activation = activated(),
): Promise<PluginResult<void>> {
  if (!activation)
    return pluginError("permission-denied", "A user gesture is required", {
      details: { reason: "no-user-activation" },
    });
  try {
    const parsed = new URL(url);
    if (
      typeof url !== "string" ||
      utf8Bytes(url) > 2048 ||
      !["http:", "https:"].includes(parsed.protocol)
    )
      throw new Error();
    window.open(parsed.href, "_blank", "noopener,noreferrer");
    return pluginOk(undefined);
  } catch {
    return pluginError(
      "invalid-input",
      "Link must be HTTP or HTTPS within 2 KiB",
    );
  }
}
const state = () =>
  props.call.id
    ? (props.message.toolCards?.[props.call.id]?.state ?? null)
    : null;
if (!bridge)
  watch(
    () => props.message.toolCards,
    () => {
      live.updateState(state());
    },
    { deep: true },
  );
let stateSubscription: Subscription | undefined;
const stateMessageId = props.message.id;
const stateCallId = props.call.id ?? "";
let persistedRevision = 0;
const workspaceCurrent = () =>
  scope.db === getDb() && scope.generation === getWorkspaceGeneration();
async function readPersistedState(source: string | null) {
  const row = await scope.db.messages.get(stateMessageId);
  const data = row?.data;
  return row &&
    !row.deleted &&
    row.thread_id === source &&
    row.role === "assistant" &&
    data &&
    typeof data === "object" &&
    "tool_cards" in data
    ? (readToolCardStates(data.tool_cards)?.[stateCallId]?.state ?? null)
    : null;
}
const live = createToolCardContext({
  call: props.call,
  messageId: props.message.id,
  state: state(),
  theme: theme.value,
  runtime: props.binding.source.kind === "page" ? "page" : "frame",
  setState: async (value) => {
    const target = actionScope();
    if (!target.threadId || !target.sourceThreadId)
      return pluginError("stale-context", "The card conversation changed");
    const result = await (bridge?.writeState(
      props.message.id,
      props.call.id ?? "",
      value,
      target,
    ) ??
      Promise.resolve(
        pluginError("unsupported", "This card is outside a chat pane"),
      ));
    if (bridge && workspaceCurrent() && !live.card.signal.aborted && target.sourceThreadId === sourceThreadId.value) {
      try {
        // Hooks may normalize the input or delay completion after another
        // write. Reconcile from storage even when liveQuery has not fired yet.
        const revision = persistedRevision;
        const saved = await readPersistedState(target.sourceThreadId);
        if (
          workspaceCurrent() &&
          !live.card.signal.aborted &&
          revision === persistedRevision
        ) {
          persistedRevision++;
          live.updateState(saved);
        }
      } catch {
        fail("state-unavailable");
      }
    }
    return result;
  },
  send,
  openLink,
  onError: () => fail("mount-error"),
});
const savedResult = ref<{ reference: string; value: string }>();
const readSavedResult = computed(() => props.binding.source.kind === "page" && props.binding.source.readSavedResult === true);
const reload = ref(0);
if (media) provide(reloadCardResultKey, () => { reload.value++; });
watch([near, readSavedResult, sourceThreadId, reload, () => props.call.result, () => props.call.id, () => props.call.status], ([loaded, enabled, source, , reference, callId, status], _, onCleanup) => {
  savedResult.value = undefined;
  if (!loaded || !enabled || !reference || !callId || !source || !workspaceCurrent() || live.card.signal.aborted) return;
  if (parseToolResultArtifact(reference)?.threadId !== source) return;
  const identity = { threadId: source, parentAssistantId: props.message.id, callId };
  let nudged = false;
  const wake = () => {
    if (!nudged && status === "complete" && workspaceCurrent() && !live.card.signal.aborted) {
      nudged = true;
      nudgeWorkspaceSyncPull(getActiveWorkspaceId());
    }
  };
  // Storage may synchronize after the assistant row that references it.
  const subscription = retryLiveQuery(async () => {
    // A failed storage read must not invalidate a previously verified result.
    // Missing, deleted or corrupt chunks still clear it and stay observable.
    let interrupted = false;
    try {
      return await readToolResultStorage(reference, async id => {
        try { return await scope.db.kv.get(id); }
        catch (cause) { interrupted = true; throw cause; }
      });
    } catch (cause) {
      if (interrupted) throw cause;
      return undefined;
    }
  }, scope.db, () => workspaceCurrent() && !live.card.signal.aborted)
    .subscribe({
      next(value) {
        if (!workspaceCurrent() || live.card.signal.aborted) return;
        if (value === undefined) wake();
        savedResult.value = value !== undefined && matchesToolResultStorage(reference, value, identity)
          ? { reference, value } : undefined;
      },
      error() { savedResult.value = undefined; wake(); },
    });
  onCleanup(() => subscription.unsubscribe());
}, { immediate: true });
// History refreshes can replace a call without changing its card snapshot.
// Watch the context's fields so unrelated text saves do not reparse its data.
watch(
  [
    () => props.call.status,
    () => props.call.args,
    () => props.call.result,
    () => props.call.error,
    savedResult,
    theme,
  ],
  () => {
    const saved = savedResult.value;
    live.update(saved && saved.reference === props.call.result ? { ...props.call, result: saved.value } : props.call, theme.value);
  },
);
let lazyObserver: IntersectionObserver | undefined;
let visibilityObserver: IntersectionObserver | undefined;
let resizeObserver: ResizeObserver | undefined;
let stopTheme: (() => void) | undefined;
let stopWorkspace: (() => void) | undefined;
function stopLiveResources() {
  stopWorkspace?.();
  stopWorkspace = undefined;
  stateSubscription?.unsubscribe();
  lazyObserver?.disconnect();
  visibilityObserver?.disconnect();
  stopTheme?.();
}
onMounted(() => {
  if (!root.value) return;
  if (!workspaceCurrent()) {
    live.dispose();
    return;
  }
  stopWorkspace = subscribeActiveWorkspaceDb(() => {
    stopLiveResources();
    live.dispose();
  });
  if (props.binding.source.kind === "unsupported") {
    fail(props.binding.source.code);
    return;
  }
  if (bridge && props.call.id) {
    watch(sourceThreadId, (source, previous) => {
      stateSubscription?.unsubscribe();
      persistedRevision++;
      if (previous) live.updateState(null);
      if (!source || !workspaceCurrent() || live.card.signal.aborted) return;
      stateSubscription = liveQuery(() => readPersistedState(source)).subscribe({
        next: (value) => {
          if (workspaceCurrent() && source === sourceThreadId.value && !live.card.signal.aborted) {
            persistedRevision++;
            live.updateState(value);
          }
        },
        error: () => fail("state-unavailable"),
      });
    }, { immediate: true });
  }
  theme.value = readToolCardTheme(root.value);
  const scrollRoot = root.value.closest(".chat-message-list");
  if (!near.value) lazyObserver = new IntersectionObserver(
    (entries) => {
      if (live.card.signal.aborted) return;
      if (entries.some((entry) => entry.isIntersecting)) {
        // An earlier card mount or scroll can move this card after the browser
        // sampled the entry. Do not preload using that stale position.
        if (scrollRoot && root.value) {
          const viewport = scrollRoot.getBoundingClientRect();
          const target = root.value.getBoundingClientRect();
          if (
            target.bottom < viewport.top - CARD_PRELOAD_PX ||
            target.top > viewport.bottom + CARD_PRELOAD_PX ||
            target.right < viewport.left - CARD_PRELOAD_PX ||
            target.left > viewport.right + CARD_PRELOAD_PX
          ) {
            // The target may return before the browser samples another frame,
            // leaving its last intersection unchanged. Request a fresh entry.
            lazyObserver?.disconnect();
            lazyObserver?.observe(root.value);
            return;
          }
        }
        mountStarted = performance.now();
        near.value = true;
        lazyObserver?.disconnect();
      }
    },
    { root: scrollRoot, rootMargin: `${CARD_PRELOAD_PX}px` },
  );
  lazyObserver?.observe(root.value);
  visibilityObserver = new IntersectionObserver(
    (entries) => {
      visible.value = (entries[0]?.intersectionRatio ?? 0) >= 0.25;
    },
    { root: scrollRoot, threshold: [0.25] },
  );
  visibilityObserver.observe(root.value);
  watch(heightKey, key => {
    reservedHeight.value = key && root.value ? previousHeight(key, root.value.clientWidth) : undefined;
  }, { immediate: true });
  resizeObserver = new ResizeObserver(([entry]) => {
    const slot = root.value;
    const key = heightKey.value;
    if (key && entry && slot?.clientWidth) {
      const width = slot.clientWidth;
      if (widget) {
        if (slot.querySelector('[data-widget-ready]') && !slot.querySelector('[data-widget-pending]')) {
          rememberHeight(key, width, slot.offsetHeight);
        }
      } else if (media || mountMs.value !== undefined) {
        lastBox = { key, width, height: slot.offsetHeight };
      }
      // Hidden panes can mount at zero width. Check again on reveal and
      // release stale measurements when the pane is resized.
      reservedHeight.value = previousHeight(key, width);
    }
    emit("resize");
  });
  resizeObserver.observe(root.value);
  stopTheme = observeToolTheme(() => {
    if (root.value) theme.value = readToolCardTheme(root.value);
  });
});
function mediaShown() {
  const shown = root.value?.querySelector<HTMLImageElement | HTMLVideoElement>('[data-media-ready] :is(img, video)');
  if (shown instanceof HTMLVideoElement) return !shown.error && (shown.videoWidth > 0 || !!shown.poster);
  return !!shown?.complete && shown.naturalWidth > 0;
}
onBeforeUnmount(() => {
  // An exact placeholder match produces no resize on load. Retain the last
  // observed box, but for media only once it shows, never a loading or error row.
  clearTimeout(settleTimer);
  if (lastBox && lastBox.key === heightKey.value && !failure.value && (!media || mediaShown())) {
    rememberHeight(lastBox.key, lastBox.width, lastBox.height);
  }
  stopLiveResources();
  live.dispose();
  resizeObserver?.disconnect();
  void bridge?.flush(props.message.id, props.call.id);
});
</script>
<template>
  <div
    ref="root"
    class="tool-card-slot min-w-0 max-w-full"
    role="group"
    :aria-label="label"
    :data-widget-reserved="reserved === 'widget' || undefined"
    :data-media-reserved="reserved === 'media' || undefined"
    :data-card-reserved="reserved === 'card' || undefined"
    :data-tool-card="call.name"
    :data-card-mount-ms="mountMs"
    :style="{
      minHeight: failure ? undefined : (binding.minHeight ?? 64) + 'px',
      '--card-reserve': !failure && reservedHeight ? reservedHeight + 'px' : undefined,
    }"
    :data-card-chrome="binding.chrome ?? 'card'"
  >
    <template v-if="failure"
      ><ToolCallIndicator :tool-calls="[call]" />
      <div class="text-xs opacity-60">
        {{ label }} preview unavailable.
        <details><summary>Technical details</summary>{{ failure }}</details>
      </div></template
    >
    <template v-else-if="near">
      <ToolCardPageHost
        v-if="binding.source.kind === 'page'"
        :module="binding.source.module"
        :card="live.card"
        @mounted="report('mounted')"
        @failed="fail"
      />
      <ToolCardFrameHost
        v-else
        :binding="binding"
        :card="live.card"
        :label="label"
        :visible="visible"
        :send="send"
        :open-link="openLink"
        @mounted="report('mounted')"
        @failed="fail"
      />
    </template>
  </div>
</template>
<style scoped>
.tool-card-slot {
  overflow: hidden;
  overflow-wrap: anywhere;
}
/* Reserve the entire preview (including source rows) during virtualization.
   Release the floor immediately when the new content is measurable. */
.tool-card-slot[data-widget-reserved]:has([data-widget-pending]),
.tool-card-slot[data-widget-reserved]:not(:has([data-widget-ready])) {
  min-height: var(--card-reserve) !important;
}
/* Hold the exact previous media + controls footprint while the component,
   file access check and decode settle. Release on ready or error. */
.tool-card-slot[data-media-reserved]:not(:has([data-media-card])),
.tool-card-slot[data-media-reserved]:has([data-media-restoring]) {
  height: var(--card-reserve);
}
.tool-card-slot[data-card-reserved] {
  min-height: var(--card-reserve) !important;
}
.tool-card-slot[data-card-chrome="card"] {
  background: var(--md-surface-container-low);
  border: var(--md-border-width-subtle, 1px) solid var(--md-outline-variant);
  border-radius: var(--md-border-radius);
  padding: 12px;
}
.tool-card-slot :deep(iframe),
.tool-card-slot :deep(img) {
  max-width: 100%;
}
</style>
