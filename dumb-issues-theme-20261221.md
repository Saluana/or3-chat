# or3-chat: neckbeard review of the theme system

Reviewed on 2026-12-21 against the working tree on `or3-cloud`, at commit `2d61af8ca8eef13a995d9bfe17b9462f61f8117a` plus uncommitted changes in the working tree (264–273 dirty paths at review time), along with `/Users/brendon/Documents/or3/or3-theme-cyberpunk`.

**47 findings: 9 P1, 26 P2, 12 P3.**
Nothing in any repository was modified (other than creating this findings file). All browser benchmarks, ablation builds, and failure reproductions ran on isolated APFS copy-on-write clones under `/private/tmp/`.

---

## Executive verdict: can theme switching be quicker and less janky?

**Yes — dramatically so.** Right now, switching themes on a realistic 6-tab workspace takes **130–262 ms on an M-series Mac (1× CPU)** and **450–938 ms under 4× CPU throttling** — with cold first-visit settlement stretching to **1,070–1,118 ms**, the entire chat composer **vanishing for 2–5 frames** on 4 of 6 themes, a **600+ ms four-stage font and wallpaper pop-in parade**, buttons visibly dragging the old theme's blue across frames, and **14.2 ms/frame of main-thread style churn** for ~10 frames *after* paint.

The most humiliating part is **why**:

1. **The synchronous commit itself (`90.theme.client.ts:510–586`) is actually pretty well ordered** — disabling old sheets, flipping `data-theme`, injecting variables, and swapping config all happen in one task with no `await`.
2. **You then immediately throw away ~113 ms of that work on every single switch** because `WorkspaceTabBar.vue` wraps all open tabs in Vue's `<TransitionGroup move-class="workspace-tab-no-move">` — explicitly disabling move animations (`transition: none`) — while reading `useThemeOverrides` for a **`div#shell.tab-overflow` rule that does not exist in any theme** (every theme defines `button#shell.tab-overflow`). On every switch, `<TransitionGroup>` re-renders and calls `getBoundingClientRect()` on every tab + appends a hidden clone and calls `getComputedStyle()` just to prove `workspace-tab-no-move` has no transform transition. That forces **two synchronous full-document layouts (`64.5 ms` + `48.1 ms` = `112.6 ms`)** right inside `setActiveTheme()`.
3. **You force Blink to lay out 5 invisible chat tabs on every switch.** Cached background tabs in `PageShell.vue:3741–3749` use `visibility: hidden; contain: strict` instead of `content-visibility: hidden`, leaving **3,139 of 3,514 DOM nodes** in active layout and letting `or3-scroll` run `getBoundingClientRect()` loops across all 6 chats. Adding **one CSS rule** (`.workspace-pane-cached-hidden:not([data-swipe-preview]) { content-visibility: hidden }`) in a live Chromium A/B cut 6-tab revisit paint time by **56% immediately** (`172.2 ms → 75.0 ms`; Material `225.5 ms → 83.6 ms`).
4. **Four 580-byte composer wrapper chunks blow up every mounted TipTap editor.** `blank`, `carbon`, `material`, and `liquid-glass` each override `chat-input` with a 12-line `<script setup>` wrapper whose only job is `<div class="X-chat-shell"><ChatInputDropper v-bind="$attrs" :container-width="1" /></div>`. Even funnier: `nuxt.config.ts:1127–1133` **already bundles all four wrappers' scoped CSS into one `composer-styles.*.css` file on first load**. So on cold first switch you blank out the entire composer for 2–5 frames just to fetch a **580-byte JS file**, unmount and remount all 6 mounted TipTap editors, wipe focus, turn `Cmd+Z` into a single-step nuke that deletes your entire draft, abort in-flight uploads, strand >3 queued files in `pending` forever (locking Send), shift scroll by up to 403 px, and — as a bonus — **break `cardComposer.captureDraft()` and `cardComposer.getSendOptions()` on 4 of 6 themes including the default `blank` theme**.
5. **Under the hood, the state and persistence layer is full of silent data-loss landmines.** Switching themes in Tab B wipes Tab A's custom colors. A dropped JS chunk jumps to `blank` and overwrites your saved choice everywhere. Migrated users get silently reset to the default theme whenever the default changes. Workspace A's click can persist into Workspace B. The "Backgrounds" master toggle doesn't disable backgrounds. And `link.disabled = true` discards the parsed CSSOM sheet in all three browser engines, producing a **38-frame (616 ms) unstyled flash** when a revisited sheet is evicted from cache.

### Measured latency: baseline vs. ablations vs. live A/B (6 open chat tabs, 40 rich messages each)

All builds are production `npm run build` outputs from isolated clones with identical seeded IndexedDB state, zero profiler overhead, and zero layout-forcing rAF reads (`ablation.mjs` + `trace-stacks.mjs`):

| Variant | CPU | Revisit avg `flipMs` / `paintMs` | Worst revisit (`carbon→material`) | Cold 1st-visit `settledMs` (`blank→carbon` / `carbon→material`) | Composer blank frames | Composer remounts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline** (`3977`) | 1× | `154.6 ms` | `223 ms` | `264 ms` / `254 ms` | 7 frames | 6/7 |
| **No composer swap** (`var/swap`, `3979`) | 1× | `144.1 ms` | `201 ms` | `137 ms` / `202 ms` | **0** | **0/7** |
| **No swap + config diff** (`var/both`, `3980`) | 1× | `139.0 ms` | `216 ms` | `140 ms` / `189 ms` | **0** | **0/7** |
| **Baseline** (`3977`) | 4× | `606.6 ms` | `938 ms` | `1,118 ms` / `1,070 ms` | 11 frames | 6/7 |
| **No composer swap** (`var/swap`, `3979`) | 4× | `560.0 ms` | `959 ms` | `484 ms` / `676 ms` | **0** | **0/7** |
| **No swap + config diff** (`var/both`, `3980`) | 4× | `529.7 ms` | `750 ms` | `537 ms` / `680 ms` | **0** | **0/7** |
| **Live A/B: `var/both` (as-is)** | 1× | `172.2 ms` (`api 109.0`) | `225.5 ms` | — | 0 | 0 |
| **Live A/B: `+ content-visibility: hidden` on hidden tabs** | 1× | **`75.0 ms`** (`api 46.4`, **-56%**) | **`83.6 ms`** (**-63%**) | — | 0 | 0 |
| **Live A/B: `+ content-visibility: hidden + transition: none`** | 1× | **`71.6 ms`** (`api 46.6`) | **`83.2 ms`** | — | 0 | 0 |

*(Note: Live A/B `paintMs` measures to the second `rAF` after `setActiveTheme()`, while `ablation.mjs` `flipMs` measures to the first `rAF` observing `data-theme`. Even inside the `75.0 ms` result, `WorkspaceTabBar`'s `<TransitionGroup>` still accounts for most of the remaining `46.4 ms` `apiMs`.)*

### Fast-path optimization recipe (ordered by user-perceived ROI)

| Priority | Change | What it fixes |
| --- | --- | --- |
| **1** | Delete the 4 built-in `ChatInput.vue` wrappers; keep one static `<ChatInputDropper>` inside one stable shell and move their CSS under `[data-theme="..."]` | Eliminates 100% of composer blank gaps, 100% of editor remounts across built-ins, focus loss, `Cmd+Z` draft wipe, attachment abort/stuck-`pending`, scroll jump, and fixes `cardComposer` methods on all 4 themes including `blank`. |
| **2** | Add `content-visibility: hidden` to `.workspace-pane-cached-hidden:not([data-swipe-preview])` | Cuts 6-tab switch paint latency by **56–63%** in one line by taking 5 invisible tabs (~2,500 nodes) out of style recalc and layout. |
| **3** | Stop `WorkspaceTabBar.vue` from re-rendering `<TransitionGroup>` on theme switch (delete dead `barProps` `div#shell.tab-overflow`, isolate tab icon components, or drop `<TransitionGroup>` since `move-class` is `transition: none`) | Eliminates **112.6 ms** of synchronous forced layout (`64.5 ms` + `48.1 ms`) inside `setActiveTheme()`. |
| **4** | Toggle `data-theme-switching` on `<html>` (`* { transition: none !important }`) across commit + 2 `rAF`s | Kills old-color buttons lingering on new backgrounds AND kills **14.2 ms/frame × ~10 frames** of post-paint `UpdateLayoutTree` thrash. |
| **5** | Use `link.sheet.disabled = true` (or `media="not all"`) instead of `link.disabled = true`, and await reload if `link.sheet === null`; release losing sheets on superseded switches | Keeps parsed CSSOM sheets alive in Chromium/WebKit/Firefox, kills the 38-frame cold-cache unstyled flash, and kills `retro` leaks. |
| **6** | Prewarm CSS (`media="not all"`), primary font (`document.fonts.load` with timeout), and background images (`Image.decode()`) on option hover/focus/idle — and generate swatch hexes at build time instead of importing all 6 themes + 413 KB icons when Appearance opens | Eliminates the 600+ ms font + wallpaper pop-in parade AND stops Appearance mount from eagerly loading every inactive theme. |
| **7** | Move the hidden `actionIconClasses` `<UIcon>` CSS installer to one app-level host keyed by semantic token (not resolved glyph name) | Kills 54 unnecessary `UIcon`/`NuxtIcon`/`NuxtIconCss` mount/unmount cycles per switch across 6 tabs. |

Combined, items 1–7 take a realistic 6-tab revisit switch from **172–262 ms (1×) / 607–938 ms (4×) + jank** down to **~20–35 ms (1–2 frames)** with zero blank gaps, zero remounts, and zero pop-in stages.

---

## Summary checklist

- [x] 01 — `[P1]` Four 580-byte composer wrappers nuke every mounted TipTap editor on 28 of 30 theme pairs
- [x] 02 — `[P1]` Wrapper themes — including the default `blank` theme — silently hide all 9 `ChatInputDropper` exposed methods
- [x] 03 — `[P1]` `WorkspaceTabBar`'s `<TransitionGroup>` forces 112.6 ms of layout on every switch for a nonexistent override and a disabled move animation
- [x] 04 — `[P1]` Five invisible cached tabs stay in active layout (`visibility: hidden` instead of `content-visibility: hidden`)
- [x] 05 — `[P1]` A theme selection started in workspace A can persist into workspace B
- [x] 06 — `[P1]` `useThemeSelection` permanently sticks at `null` after a mid-load workspace switch and never follows live workspace changes
- [x] 07 — `[P1]` Startup KV reconciliation, workspace template defaults, and manual theme clicks overwrite each other and strand ownership
- [x] 08 — `[P1]` Background image uploads can cross workspace and light/dark mode boundaries
- [x] 09 — `[P1]` `scripts/build-theme-css.ts` deletes every unrelated `.css` file in any custom output directory
- [x] 10 — `[P2]` `link.disabled = true` discards parsed stylesheets in all three engines, causing a 38-frame (616 ms) unstyled flash on cache eviction
- [x] 11 — `[P2]` Switching themes in Tab B wipes out Tab A's custom colors and appearance settings
- [x] 12 — `[P2]` A failed theme chunk jumps to `blank` and permanently saves `blank` over your chosen theme
- [x] 13 — `[P2]` Default-theme migration resets migrated users who chose another theme, while SSR's half-migration resurrects the old default on reload
- [x] 14 — `[P2]` Zero click-path prewarming produces a 600+ ms pop-in parade — while opening Appearance eagerly loads all 6 themes and 413 KB of icons just for 4 swatch dots
- [x] 15 — `[P2]` Buttons cross-fade with `transition-colors` while surfaces snap, burning 14.2 ms/frame for ~10 frames after paint
- [x] 16 — `[P2]` No pending state, no error feedback, and `setActiveTheme()` swallows failures as `void`
- [x] 17 — `[P2]` Superseded switches leave losing stylesheets enabled, and `retro`'s 5 unscoped selectors leak into 4 other themes
- [x] 18 — `[P2]` Cancelled dark/light `applyMergedTheme` permanently leaves the wrong inline colors on `<html>`
- [x] 19 — `[P2]` The "Backgrounds" master toggle (`backgrounds.enabled = false`) does not disable backgrounds or gradients
- [x] 20 — `[P2]` Revoking a shared background file hash blanks the active mode indefinitely
- [x] 21 — `[P2]` Background layout controls disagree with the renderer (inherited `fit: 'cover'` wins over user `sizePx`; "Theme pattern" applies 3 hardcoded assets)
- [x] 22 — `[P2]` Debounced appearance controls drop concurrent layer edits and write into the wrong light/dark mode
- [x] 23 — `[P2]` Template palette defaults get persisted as permanent user snapshots and ignore later revisions
- [x] 24 — `[P2]` Unguarded `localStorage` writes mid-commit and unguarded `decodeURIComponent` in `readCookie` can half-switch the app or throw on boot
- [x] 25 — `[P2]` Legacy `localStorage.activeTheme` migration is re-armed on every single switch
- [x] 26 — `[P2]` Nine hidden action-icon preloads × 6 tabs (`:key="name"`) destroy and recreate 54 icon subtrees every switch
- [x] 27 — `[P2]` `replaceReactiveObject`, monolithic `iconRegistry` cache, and `v-theme` fan out 450–506 component updates across hidden tabs
- [x] 28 — `[P2]` `ToolCardSlot` rereads 57 computed properties per card (twice per switch) and reads nonexistent radius token names
- [x] 29 — `[P2]` Production ships redundant unhashed `/themes/*.css` exports, precaches them in `sw.js`, and serves `/themes/**` as immutable forever
- [x] 30 — `[P2]` Standalone `loadThemeCSS` silently succeeds on failure, lacks in-flight dedupe, and permanently blocks retries
- [x] 31 — `[P2]` A stylesheet failure during hydration leaves SSR and client component trees mismatched and stalls reconciliation
- [x] 32 — `[P2]` Theme compiler accepts duplicate names and multiple defaults, writes partial manifests on failure, and symlinked installs break icon discovery
- [x] 33 — `[P2]` Admin "Preview here" persists over your real theme, offers unbuilt themes, checks default-uninstall protection only in UI (after switching away!), and rollback deletes restored projections
- [ ] 34 — `[P2]` Runtime class selector engine misses DOM additions and loses classes on Vue re-patch *(fixed in `or3-chat`)*; external `or3-theme-cyberpunk` collides with built-in `cyberpunk` *(outside `or3-chat` worktree)*
- [x] 35 — `[P2]` Declarative theme validation leaves selector strings, legacy fonts, arbitrary palette keys, and background image URLs unchecked
- [x] 36 — `[P3]` Appearance settings sidebar icons snapshot `useIcon(...).value` at setup and stay stuck on the old theme forever
- [x] 37 — `[P3]` `v-theme` directive restores stale pre-Vue inline style snapshots and passes camelCase property names to `setProperty()`
- [x] 38 — `[P3]` Redundant SSR/hydration `appConfig` replacement over `{}` payload, double override sorting, and preparing disabled cookie themes before rejecting them
- [x] 39 — `[P3]` `SavedThemes.vue` re-parses and re-serializes the full two-mode appearance state once per preset candidate
- [x] 40 — `[P3]` Contrast-only root class changes bypass background dimming, and dark variable selectors miss dark contrast classes
- [x] 41 — `[P3]` `validate-theme.ts` rejects `oklch(...)` in Node while accepting numeric `123`; selector attribute operators for `data-id`/`data-context` are silently ignored
- [x] 42 — `[P3]` Semantic `success`/`warning` aliases apply only to user overrides, not base themes
- [x] 43 — `[P3]` Workspace-profile startup race (`10` before `92`) and teardown registered on an unsupported `app:beforeUnmount` hook
- [x] 44 — `[P3]` `liquid-glass/behavior.ts` interleaves geometry reads and DOM/style writes across lenses
- [x] 45 — `[P3]` `trusted-ui-kit.ts` freezes the outer API while exposing writable `activeTheme` and `activeComponents` refs
- [x] 46 — `[P3]` Empty-chat backdrop remounts via `:key`, and chat scroll jumps by up to -403/+366 px across switches
- [x] 47 — `[P3]` Dead code, misleading comments, non-runtime "runtime" tests, and 59 duplicated selectors between `blank` and `carbon` composers *(note: root `app.config.ts` kept because `shared/cloud/wizard/ui-build.ts` imports it)*

---

## What was and was not checked

- **Reproduced live in production Chromium / WebKit / Firefox (15):** findings 01, 02, 03, 04, 10, 11, 12, 13, 14, 15, 16, 17, 26, 27, 46. Measured against isolated production builds (`SSR_AUTH_ENABLED=false`, `OR3_SYNC_ENABLED=false`, cloud/storage/background streaming disabled, service workers blocked for deterministic cache testing): baseline (`app`), component counter (`var/count`), no-composer-swap (`var/swap`), and no-composer-swap + `replaceReactiveObject` equality diff (`var/both`), plus live CSS A/B injection for `content-visibility: hidden` and `transition: none`.
- **Reproduced via in-memory source probes against real modules (6):** findings 06, 18, 19, 20, 21, 41 (plus independent SFC compilation of all 4 `ChatInput.vue` wrappers in jsdom confirming finding 02).
- **Measured in built `.output` artifacts and source AST/regex scans (4):** findings 14 (413,376 bytes of generated icon modules), 29 (`sw.js` precache + `.output/public/themes`), 34 (0 runtime `class` entries across 622 built-in selectors), 47 (selector duplication, dead exports).
- **Traced by reading source code only (22):** findings 05, 07, 08, 09, 22, 23, 24, 25, 28, 30, 31, 32, 33, 35, 36, 37, 38, 39, 40, 42, 43, 44, 45.
- **Not run:** live cloud auth/sync/workspace-template server flows, real admin extension install/uninstall on disk, service-worker-enabled precache timing, or repository test/lint suites (no repo code was changed).

---

# P1

## 01 — [P1] Four 580-byte composer wrappers nuke every mounted TipTap editor on 28 of 30 theme pairs

**Evidence:** Reproduced live in Chromium (frame captures, ablation builds, focus & undo probe) + code trace.
**Location:** [blank/components/ChatInput.vue:1-12](/Users/brendon/Documents/or3/or3-chat/app/theme/blank/components/ChatInput.vue:1), [carbon/components/ChatInput.vue:1-12](/Users/brendon/Documents/or3/or3-chat/app/theme/carbon/components/ChatInput.vue:1), [material/components/ChatInput.vue:1-12](/Users/brendon/Documents/or3/or3-chat/app/theme/material/components/ChatInput.vue:1), [liquid-glass/components/ChatInput.vue:1-12](/Users/brendon/Documents/or3/or3-chat/app/theme/liquid-glass/components/ChatInput.vue:1), [theme-components-registry.ts:157-215](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-components-registry.ts:157), [ChatContainer.vue:249-276](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:249), [nuxt.config.ts:1127-1133](/Users/brendon/Documents/or3/or3-chat/nuxt.config.ts:1127), [useChatInputAttachments.ts:103-107,215-240,255-281](/Users/brendon/Documents/or3/or3-chat/app/components/chat/chat-input/useChatInputAttachments.ts:103).

`blank`, `carbon`, `material`, and `liquid-glass` each register a custom `chat-input` component in `theme.ts`. Every single one of those four files has the exact same 12-line template and script:

```vue
<template>
    <div class="carbon-chat-shell">
        <ChatInputDropper class="carbon-chat-dropper" v-bind="$attrs" :container-width="1" />
    </div>
</template>
```

Because each wrapper becomes a distinct `defineAsyncComponent` (`lazyNavigationView(loader, true)` with **no loading component**), Vue's `<component :is="$theme.activeComponents.value['chat-input']">` destroys and recreates `ChatInputDropper` — and its entire TipTap/ProseMirror instance — across **all mounted chat tabs** on **28 of 30 ordered theme transitions** (every transition except `retro ↔ cyberpunk`).

Here is the punchline that should actually make you cry: `nuxt.config.ts:1127–1133` **already merges all four wrappers' scoped CSS into one `composer-styles.7ar59Atf.css` chunk loaded on initial boot** (`44 KB` raw, `3.8 KB` Brotli). The emitted JS chunks for the wrappers are **`DaXJiXH5.js` (580 bytes)**, **`QXuN7-07.js` (572 bytes)**, and **`DKlWavGt.js` (594 bytes)**. You are paying all of the following for 580 bytes of `<div>`:

1. **Composer disappears completely for 2–5 frames on first switch** (`carbon`: 3–4 frames, 50–80 ms on fast4g; `material`: 4–5 frames, 83 ms; `liquid-glass`: 2 frames). On 4× CPU / 6 tabs, cold `blank → carbon` `settledMs` was **1,118 ms** vs. **484 ms** with wrappers removed (`var/swap`), and `carbon → material` was **1,070 ms** vs. **676 ms**. Visual frames (`s0.png`, `s1.png`) show the bottom of the screen completely empty while the hero drops down, then jumps back up when the composer pops in.
2. **Focus is lost** on every remount (`document.activeElement` drops from `Message input` to `BODY`).
3. **Pressing `Cmd+Z` after switching themes deletes your entire draft in one shot.** Reproduced live (`verify-more.mjs` Test 3c): typing `'first words '`, pausing, typing `'second words'`, switching `blank → carbon`, clicking back in, and pressing `Meta+z` turned the entire draft into `''`! Because remounting TipTap restores the saved draft as one `setContent()` transaction over an empty document.
4. **Every mounted composer runs a synchronous `offsetHeight` layout read in `onMounted`** (`ChatInputDropper.vue`, `310.8 ms` self time across 10 switches in 6 tabs in the baseline CPU profile), plus `<Transition>`/`<Presence>` teardown/mount (`203.6 ms`), plus 24 ms in `AbortController.abort()`.
5. **In-flight file attachments abort silently, and >3 queued files stay stuck at `pending` forever.** Unmounting triggers `onScopeDispose → dispose() → invalidateIntake() → intakeController.abort()`. Files in the 3 active lanes abort with an error and no message (`file-upload-utils.ts:330–331`). Files 4+ queued behind `lanes[lane].then(run)` hit `attachmentOwner.assertCurrent()` (`useChatInputAttachments.ts:228`), throw `AbortError` *before* `persistAttachment()` ever runs, get swallowed by `if (!controller.signal.aborted) throw error;` (line 237), and remain `status: 'pending'` inside the tab draft restored by the remounted composer — keeping `sendBusy` (`ChatInputDropper.vue:2202`) permanently `true` until manually removed.

**Fix:** Delete the four built-in `ChatInput.vue` wrappers. Render one permanent shell + static `<ChatInputDropper>` in `ChatContainer.vue`, let themes declare a shell layout mode/class (e.g. `compact` vs `full` for `:container-width="1"`), and move the four wrappers' CSS into their `[data-theme="..."]` stylesheets. Keep `customComponents['chat-input']` for genuine third-party replacement composers — and preload any custom async component inside the `Promise.all` at `90.theme.client.ts:491` before commit so even third-party composers never flash blank.

---

## 02 — [P1] Wrapper themes — including the default `blank` theme — silently hide all 9 `ChatInputDropper` exposed methods

**Evidence:** Reproduced live in Chromium across all 6 themes (`verify-composer-bugs.mjs` Test A) AND via SFC compilation in jsdom.
**Location:** [blank/components/ChatInput.vue:8-12](/Users/brendon/Documents/or3/or3-chat/app/theme/blank/components/ChatInput.vue:8), [carbon/components/ChatInput.vue:8-12](/Users/brendon/Documents/or3/or3-chat/app/theme/carbon/components/ChatInput.vue:8), [material/components/ChatInput.vue:8-12](/Users/brendon/Documents/or3/or3-chat/app/theme/material/components/ChatInput.vue:8), [liquid-glass/components/ChatInput.vue:8-12](/Users/brendon/Documents/or3/or3-chat/app/theme/liquid-glass/components/ChatInput.vue:8), [ChatContainer.vue:256,1563,1579,1832,2424](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:256), [ChatInputDropper.vue:2696-2703](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatInputDropper.vue:2696).

Vue `<script setup>` components are closed by default. None of the four `ChatInput.vue` wrappers calls `defineExpose`. When `ChatContainer.vue:256` binds `ref="cardComposer"`, it receives the empty wrapper proxy instead of `ChatInputDropper`.

Live inspection of `vnode.component.refs.cardComposer` in production Chromium across all 6 themes:

| Theme | `captureDraft` | `getSendOptions` | Exposed keys |
| --- | --- | --- | --- |
| **`blank` (default!)** | **`undefined`** | **`undefined`** | `[]` |
| `carbon` | **`undefined`** | **`undefined`** | `[]` |
| `material` | **`undefined`** | **`undefined`** | `[]` |
| `liquid-glass` | **`undefined`** | **`undefined`** | `[]` |
| `retro` | `function` | `function` | `setText, focus, triggerSend, sendText, insertReference, attachFile, attachStoredFile, captureDraft, getSendOptions` |
| `cyberpunk` | `function` | `function` | all 9 methods |

**User-visible impact on the default theme (`blank`) and 3 others:**
- Tool-card sends (`ChatContainer.vue:1579` `...cardComposer.value?.getSendOptions?.()`) silently drop the user's selected model variant, thinking toggle, and reasoning effort.
- Retry and continue (`ChatContainer.vue:1832`, uncommitted working tree) silently drop reasoning settings.
- `PageShell.vue`'s "capture draft before workspace switch / tab check" calls (`PageShell.vue:862, 1116, 1644` via `ChatContainer.vue:2424`) are complete no-ops — losing typing within the draft debounce window.

**Fix:** Eliminating the 4 wrappers (Finding 01) fixes all built-in themes automatically. For any third-party `customComponents['chat-input']`, document and conformance-test forwarding `captureDraft` and `getSendOptions` via `defineExpose`.

---

## 03 — [P1] `WorkspaceTabBar`'s `<TransitionGroup>` forces 112.6 ms of layout on every switch for a nonexistent override and a disabled move animation

**Evidence:** Measured via CDP timeline stack traces on `var/both` (`trace-stacks.mjs`, zero composer remounts) + source verified.
**Location:** [WorkspaceTabBar.vue:20-34,98,316-321,339-342,1180-1182](/Users/brendon/Documents/or3/or3-chat/app/components/workspace-tabs/WorkspaceTabBar.vue:20).

Even after removing composer remounts AND adding deep equality diffing to `replaceReactiveObject` (`var/both`), warm revisit switches with 6 tabs still spent **75–140 ms** synchronously inside `setActiveTheme()` (`apiMs`). CDP timeline stack traces on `carbon → material` caught the culprit red-handed:

```json
{ "name": "Layout", "atMs": 7.1,  "durMs": 64.5, "dirty": 5532, "stack": ["h6@CAXHgsqK.js:4:60821", "(anon)@CAXHgsqK.js:4:74472"] }
{ "name": "Layout", "atMs": 82.2, "durMs": 48.1, "dirty": 124,  "stack": ["r@CAXHgsqK.js:4:55851", "v3@CAXHgsqK.js:4:55874", "(anon)@CAXHgsqK.js:4:73655"] }
```

Those two frames are Vue's internal `<TransitionGroup>` `render()` (`getBoundingClientRect()` on every child to record FLIP start rects) and `onUpdated()` (`appendChild(clone)` + `getComputedStyle(clone)` to check whether `move-class` has a CSS `transform` transition).

Now look at `WorkspaceTabBar.vue`:
1. Line 30 sets `move-class="workspace-tab-no-move"`, whose CSS at line 1180 is literally:
   ```css
   .workspace-tab-wrap.workspace-tab-no-move { transition: none; }
   ```
   It does not even *want* FLIP move animations!
2. Line 339 even has a comment warning: *"The tab list re-renders (and TransitionGroup re-measures every tab) when a collection it reads changes identity."*
3. Yet lines 21–24 & 316–321 put `barProps = useThemeOverrides({ component: 'div', context: 'shell', identifier: 'shell.tab-overflow', isNuxtUI: false })` AND `<UIcon :name="closeIcon" />` directly inside `WorkspaceTabBar.vue`. **No theme in the entire codebase defines `div#shell.tab-overflow`** — every theme defines **`button#shell.tab-overflow`**. So `barProps` resolves to `{}` on every theme, still invalidates on `activeTheme.value`, and forces `WorkspaceTabBar` to re-render right after `[data-theme]` and stylesheets changed.
4. Zero tabs were added, removed, or moved — yet Vue synchronously lays out **5,532 dirty objects twice (`64.5 ms + 48.1 ms = 112.6 ms`)** just to discover that `transition: none` means no move animation.

**Fix:** Remove the dead `div#shell.tab-overflow` `useThemeOverrides` binding, isolate reactive tab icons into leaf components so `WorkspaceTabBar`'s parent template never re-renders on theme switch, and replace `<TransitionGroup>` (since FLIP moves are explicitly disabled anyway) with plain per-tab CSS enter/leave animations or a non-measuring wrapper.

---

## 04 — [P1] Five invisible cached tabs stay in active layout (`visibility: hidden` instead of `content-visibility: hidden`)

**Evidence:** Measured via DOM inspection + live A/B in Chromium (`trace-both.mjs`, `trace-stacks.mjs`).
**Location:** [PageShell.vue:1404-1418,3734-3749](/Users/brendon/Documents/or3/or3-chat/app/components/PageShell.vue:3734), [or3-scroll](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:32).

`PageShell.vue` caches up to 6 chat panes on desktop (`PANE_VIEW_CACHE_SIZE = 6`) using:

```css
.workspace-pane-cached-hidden {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
    z-index: -1;
    contain: strict;
    overflow: hidden;
}
```

`contain: strict` prevents an element's internals from affecting *outside* layout, **not** the other way around: when root CSS variables, `[data-theme]`, or theme stylesheets flip, Blink still runs full style recalculation and layout inside every single hidden tab. On a 6-tab workspace, **3,139 of 3,514 DOM nodes** stay in active layout, and all 6 `or3-scroll` instances fire back-to-back `Ee()` `getBoundingClientRect()` passes (`5.1–6.4 ms × 6 = 32 ms`) after every switch.

**Live Chromium A/B on `var/both` (6 tabs, 8 warm theme switches):**
- As-is: avg `apiMs = 109.0 ms`, avg `paintMs = 172.2 ms` (`material`: `225.5 ms`).
- Adding `.workspace-pane-cached-hidden:not([data-swipe-preview]) { content-visibility: hidden !important; }`: avg **`apiMs = 46.4 ms` (-57%)**, avg **`paintMs = 75.0 ms` (-56%)** (`material`: **`83.6 ms`, -63%**).

**Fix:** Apply `content-visibility: hidden` to `.workspace-pane-cached-hidden:not([data-swipe-preview])` (removing it when `data-swipe-preview` is set for mobile tab swipe peeks), and gate `or3-scroll`'s `paddingBottom`/`paddingTop` re-measurement watcher on cached-view activity so hidden panes re-measure only when activated.

---

## 05 — [P1] A theme selection started in workspace A can persist into workspace B

**Evidence:** Traced in code.
**Location:** [90.theme.client.ts:435-547,616-630](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:435), [useThemeSelection.ts:117-152](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:117), [useWorkspaceManager.ts:19-38](/Users/brendon/Documents/or3/or3-chat/app/composables/workspace/useWorkspaceManager.ts:19).

`setActiveTheme()` captures neither the active Dexie database nor the workspace generation on entry. It awaits module loading (`setActiveThemeSafe`) and stylesheet loading (`loadThemeStylesheets`), and only calls `selectionRepository.setSelectedTheme(target)` at line 544 — which calls `getDb()` *after* all awaits have settled. Meanwhile, a workspace switch between two non-template workspaces hits `if (!workspace && !templateWorkspace) return;` at `90.theme.client.ts:618–620` without superseding the pending transaction.

If the user switches from workspace A to workspace B while A's theme click is still downloading its chunk or CSS, A's click finishes and writes A's chosen theme directly into **workspace B's IndexedDB KV, `localStorage`, and SSR cookie**.

**Fix:** Capture `getDb()`, `getWorkspaceGeneration()`, and the auth owner at `setActiveTheme()` entry; re-check them after every `await`; pass the captured DB explicitly into `setSelectedTheme()`; and supersede in-flight activations synchronously on workspace DB change.

---

## 06 — [P1] `useThemeSelection` permanently sticks at `null` after a mid-load workspace switch and never follows live workspace changes

**Evidence:** Reproduced via in-memory probe against real `useThemeSelection.ts` with mocked KV transport.
**Location:** [useThemeSelection.ts:15-33,57-110,140-160](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:57), [90.theme.client.ts:276-279,650-657](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:276).

`useThemeSelection` is a module singleton that tracks only `_loadedDbName` (never workspace generation), has **no `subscribeActiveWorkspaceDb` listener**, and **never clears `_loadPromise` in `finally`**.

Reproduced sequence:
1. Start `ensureLoaded()` while on workspace A.
2. Switch to workspace B before A's KV read settles.
3. A's read finishes and properly discards its result (`!isStillCurrent(dbName)`), leaving `_loaded = false` — **but `_loadPromise` remains set to the already-resolved promise** and `_loadPromiseDbName` is still A.
4. Switch back to workspace A and call `ensureLoaded()`.
5. Line 61 (`if (_loadPromise && _loadPromiseDbName === dbName) return _loadPromise;`) returns the dead promise immediately. **`selectedTheme` stays `null` forever** with zero further KV reads.

Conversely, switching to workspace B without triggering a new `ensureLoaded()` leaves workspace A's theme exposed in `_selectedTheme.value`, and `90.theme.client.ts` only reconciles KV once inside `onNuxtReady` at boot — never when switching workspaces live.

**Fix:** Subscribe to `subscribeActiveWorkspaceDb`, clear `_selectedTheme` and invalidate in-flight loads synchronously on switch, clear `_loadPromise` in an identity-checked `finally`, key by DB instance + generation, and reconcile workspace theme selection on every workspace switch.

---

## 07 — [P1] Startup KV reconciliation, workspace template defaults, and manual theme clicks overwrite each other and strand ownership

**Evidence:** Traced in code.
**Location:** [94.workspace-template-appearance.client.ts:30-70](/Users/brendon/Documents/or3/or3-chat/app/plugins/94.workspace-template-appearance.client.ts:30), [90.theme.client.ts:435-465,532-547,616-657](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:616).

Three independent async callers all mutate the single `activationCoordinator` revision counter:
1. **Manual click cancelled by startup KV:** User clicks a theme before `kvSelectionPromise` resolves; `onNuxtReady` sees `appliedThemeName === renderedTheme` (because the user's click hasn't committed yet!) and starts a competing `setActiveTheme(preferredTheme)`, superseding the user's explicit click.
2. **Manual click overwritten by delayed template fetch:** User switches themes while `/api/workspace-templates/defaults` is in flight; when the fetch returns, `valid()` checks only workspace/auth identity (not user intent), so it calls `activate(workspace, parsed.data.base, ...)` and reverts the user's pick to the template base.
3. **Stranded `templateWorkspace` ownership:** If a manual click supersedes a pending template activation, `commitWorkspace` never runs, leaving registered theme, palette owner, and `templateWorkspace` out of sync. On leaving a template workspace, `94.workspace-template-appearance.client.ts:44` clears the palette immediately while `90.theme.client.ts` keeps the old `templateWorkspace` until the next activation succeeds — if CSS loading fails, subsequent manual selections hit line 539 (`owner.session?.workspace?.id === templateWorkspace` → `false`) and silently stop persisting anywhere.

**Fix:** Decouple synchronous workspace-ownership state from async CSS activation; give explicit user theme selections a monotonic user-intent revision; require background startup/template reconciliation to yield whenever user intent advanced.

---

## 08 — [P1] Background image uploads can cross workspace and light/dark mode boundaries

**Evidence:** Traced in code.
**Location:** [BackgroundLayersSection.vue:317-378](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/BackgroundLayersSection.vue:317), [ThemeImagePicker.vue:221-244](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/ThemeImagePicker.vue:221), [files.ts:297-346](/Users/brendon/Documents/or3/or3-chat/app/db/files.ts:297).

`handleLayerUpload()` awaits `file.slice(...).arrayBuffer()` *before* calling `createOrRefFile()`, which is where the active DB is captured. Switching workspaces during that read writes a file chosen in workspace A into **workspace B's file store**. Worse, when the upload (or existing-image metadata read) finishes, it writes the resulting `internal-file://` hash into whichever `activeMode` (`light` vs `dark`) happens to be active at completion time, with no per-area operation revision guard.

**Fix:** Capture workspace owner/generation, target mode, and a per-area operation revision before the first `await`; pass `owner.assertCurrent` into `createOrRefFile`; and discard stale completions on workspace switch, mode switch, replacement, or unmount.

---

## 09 — [P1] `scripts/build-theme-css.ts` deletes every unrelated `.css` file in any custom output directory

**Evidence:** Traced in code.
**Location:** [scripts/build-theme-css.ts:82-120,149-162](/Users/brendon/Documents/or3/or3-chat/scripts/build-theme-css.ts:82).

The CLI takes an arbitrary output directory (`process.argv[2]`), writes generated `<theme>.css` files, and then executes:

```ts
for (const entry of await readdir(outputDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.css') && !expected.has(entry.name)) {
        await rm(join(outputDir, entry.name));
    }
}
```

There is no generated-file manifest, no header check, and no dedicated-directory guard. Running `bun scripts/build-theme-css.ts app/assets/css` silently `rm`s `main.css`, `fonts.css`, `or3-prose.css`, and every other authored `.css` file in that folder.

**Fix:** Track generated filenames in an ownership manifest inside the managed build directory and delete only previously generated files; disable cleanup entirely for arbitrary CLI output paths.

---

# P2

## 10 — [P2] `link.disabled = true` discards parsed stylesheets in all three engines, causing a 38-frame (616 ms) unstyled flash on cache eviction

**Evidence:** Reproduced live in Chromium, WebKit, and Firefox (`probe-raw.mjs`, `probe-disabled.mjs`, `verify-more.mjs` Test 1).
**Location:** [theme-manifest.ts:238-244,285-295](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-manifest.ts:238), [css-selector-runtime.ts:238-245,271-277](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/css-selector-runtime.ts:238).

The comment above `deactivateThemeStylesheets()` claims: *"Keep emitted theme stylesheets parsed but disable their rules while inactive."* It then sets `link.disabled = true` (the HTML attribute property).

Tested directly in all three engines:
- **Chromium, WebKit, AND Firefox:** setting `link.disabled = true` sets `link.sheet` to **`null`** (discarding the parsed CSSOM stylesheet!). Setting `link.sheet.disabled = true` (the CSSOM `StyleSheet.disabled` property) keeps `link.sheet` alive (`sheetKept: true`) in all three engines.
- When memory cache is warm, flipping `link.disabled = false` restores `link.sheet` synchronously from memory cache (`0` frames without sheet, `0` network requests, `0–1.8 ms`).
- **When browser cache has been evicted** (long session, mobile memory pressure, or `Cache-Control` miss): `loadThemeStylesheets` checks `if (existingLink && (stylesheetLoaded.has(dedupeKey) || existingLink.sheet))` (`theme-manifest.ts:238`), flips `existingLink.disabled = false`, and **returns immediately without awaiting `link.onload`!**
- **Reproduced live (`verify-more.mjs` Test 1, 600 ms delayed CSS after cache eviction):** `setActiveTheme('blank')` resolved in **26 ms** with `sheetAtResolve: false`, flipped `data-theme="blank"` at **27 ms**, and the browser painted **38 consecutive frames (~616 ms) with zero theme CSS** until `firstSheetAt: 643 ms`!

**Fix:** Use `if (link.sheet) link.sheet.disabled = true` (or toggle `link.media = 'not all'` / `'all'`) so engines retain the parsed CSSOM stylesheet. And in `loadThemeStylesheets()`, if `existingLink.sheet` is still `null` after re-enabling, **await `load`/`error`** instead of trusting `stylesheetLoaded.has(dedupeKey)` blindly.

---

## 11 — [P2] Switching themes in Tab B wipes out Tab A's custom colors and appearance settings

**Evidence:** Reproduced live in Chromium (`verify-more.mjs` Test 2).
**Location:** [useUserThemeOverrides.ts:148-168,211-220](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useUserThemeOverrides.ts:148).

`useUserThemeOverrides` watches `[store.light, store.dark, store.activeMode, () => themePlugin.resolversVersion.value]` and calls `scheduleCommit(store)` for all four. `scheduleCommit()` unconditionally schedules `persist(store)` 50 ms later, writing this tab's stale in-memory `light` and `dark` objects to `localStorage`. There is no `storage` event listener.

**Reproduced live:** Tab A sets custom primary color `#ff00aa` (verified in `localStorage`). Tab B — without touching any color setting — switches theme `blank → carbon`. 250 ms later, `localStorage['or3:user-theme-overrides:light']` no longer contains `#ff00aa`. Tab A's customization is permanently gone on reload. This also causes two unnecessary synchronous `localStorage.setItem(JSON.stringify(...))` writes on every single theme switch.

**Fix:** Separate `apply` from `persist`. Only call `persist(store)` when `light` or `dark` actually change due to a user mutation — never on `activeMode` or `resolversVersion` updates.

---

## 12 — [P2] A failed theme chunk jumps to `blank` and permanently saves `blank` over your chosen theme

**Evidence:** Reproduced live in Chromium (`failures.mjs` Test 1).
**Location:** [theme-loader.ts:47,88-95](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-loader.ts:47), [90.theme.client.ts:467-485,534-547](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:467), [SavedThemes.vue:331-333](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/SavedThemes.vue:331).

When a theme's JS chunk fails to download (offline, flaky mobile, or stale deploy hash):
1. `ensureThemeLoaded` swallows the error with `.catch(() => false)` and no log (`theme-loader.ts:47`).
2. `setActiveThemeSafe` falls back to `DEFAULT_THEME` (`blank`) and returns **`{ ok: true, activeTheme: 'blank', reason: 'requested-load-failed-fallback' }`**!
3. `90.theme.client.ts:485` blindly accepts `target = activation.activeTheme` (`blank`), switches the user *off* `retro` onto `blank`, and lines 534–546 **persist `blank` to `localStorage`, IndexedDB KV, and `or3_active_theme` cookie!**

**Reproduced live:** User is on `retro` (`ls: 'retro', cookie: 'retro', kv: 'retro'`). Abort Carbon's chunk (`Do5NOWOL.js`) and click Carbon → app lands on `blank` with **`ls: 'blank', cookie: 'blank', kv: 'blank'` and zero error toast**. Meanwhile `SavedThemes.vue:331–333` tells the user it couldn't apply the preset even though the base theme was already clobbered to `blank`. (Admin-disabled theme bases hit the same overwrite path at `90.theme.client.ts:455–460`.)

**Fix:** When a theme is already applied (`appliedThemeName !== null`), keep the current theme on load failure instead of falling back to `DEFAULT_THEME`, and **never persist a fallback activation**. Reserve default fallback strictly for cold boot.

---

## 13 — [P2] Default-theme migration resets migrated users who chose another theme, while SSR's half-migration resurrects the old default on reload

**Evidence:** Reproduced live in Chromium (`failures.mjs` Test 4 & `failures2.mjs` Test 4b) + SSR code trace.
**Location:** [90.theme.client.ts:236-264,588-603,648-657](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:236), [useThemeSelection.ts:38-49](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:38), [90.theme.server.ts:232-239,274-287](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.server.ts:232).

Two halves of the codebase actively sabotage each other:
1. `useThemeSelection.ts:44` migrates legacy `localStorage.activeTheme` into IndexedDB KV and then **deletes `localStorage.activeTheme`**, stating `"localStorage is no longer the source of truth"`.
2. `90.theme.client.ts:247–252` checks `const rawStoredActiveTheme = localStorage.getItem('activeTheme'); const shouldMigrateDefault = previousDefaultStored && previousDefaultStored !== DEFAULT_THEME && (!rawStoredActiveTheme || rawStoredActiveTheme === previousDefaultStored);`. Because `useThemeSelection` deleted `activeTheme`, `!rawStoredActiveTheme` is **`true`** for every migrated user!
3. Line 594 (`if (shouldMigrateDefault) return DEFAULT_THEME;`) then **ignores both their KV choice and their cookie**.

**Reproduced live (`failures2.mjs` Test 4b):** User had legacy `carbon` → one normal boot migrated it to KV (`{ shown: 'carbon', ls: null, cookie: 'carbon', kv: 'carbon' }`) → default theme changed (`previousDefaultTheme = 'retro'`, current default `'blank'`) → reload **forcibly switched the user to `blank` and overwrote `ls`, `cookie`, and `kv` with `'blank'`**.

Meanwhile on SSR (`90.theme.server.ts:234–286`): when `cookieTheme === previousDefault`, SSR renders the new `DEFAULT_THEME` and sets `or3_previous_default_theme=DEFAULT_THEME`, **without updating `or3_active_theme`**. On the client, `renderedTheme === DEFAULT_THEME`, so `onNuxtReady` sees `preferredTheme === activeTheme.value` and skips persisting! On the very next reload, `previousDefault === DEFAULT_THEME` (`shouldMigrateDefault = false`), so the untouched `or3_active_theme` cookie **resurrects the old default**.

**Fix:** Store `"follow site default"` explicitly (e.g. `null`/sentinel) distinct from an explicit user choice; check KV/cookie before declaring migration; and update `or3_active_theme` + KV whenever a migration actually triggers.

---

## 14 — [P2] Zero click-path prewarming produces a 600+ ms pop-in parade — while opening Appearance eagerly loads all 6 themes and 413 KB of icons just for 4 swatch dots

**Evidence:** Reproduced in Chromium fast4g filmstrips (`r0.png`, `r1.png`, `s0.png`, `failures2.mjs` Test 5) + source size measurement.
**Location:** [DashboardThemeSelector.vue:98-147](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/DashboardThemeSelector.vue:98), [90.theme.client.ts:467-496,585](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:467), [fonts.css:9,17,25](/Users/brendon/Documents/or3/or3-chat/app/assets/css/fonts.css:9), [theme-runtime-registry.ts:13-74](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-runtime-registry.ts:13).

Opening Appearance does the exact opposite of what makes switching fast:
- **What it DOES eagerly load (useless for fast switching):** `DashboardThemeSelector.vue:134–146` calls `themePlugin.loadTheme(name)` in a loop for **every theme (including admin-disabled themes!)** solely to regex-parse 4 swatch colors out of `cssVariables`. That downloads, compiles, freezes, registers icon collections, builds 496 Lucide aliases per theme, and builds a `RuntimeResolver` for all 6 themes — pulling in **413,376 source bytes** of per-theme icon modules alone.
- **What it does NOT prewarm (everything actually visible on click):** Verified in `failures2.mjs` Test 5: `cssOrAssetsPrefetchedOnOpen: []`, `requestsOnHover: []`. Stylesheets aren't requested until click (and are serialized *after* `setActiveThemeSafe` even though hrefs are already in `GENERATED_THEME_METADATA`). Fonts use `font-display: swap` with no `document.fonts.load()` wait (only SSR preloads a font). Wallpapers are written as raw `url()` with no `Image.decode()`. Behaviors (`liquid-glass` lens, `material` ripple) aren't even imported until *after* commit, and `liquid-glass/behavior.ts:73–74` adds another 80 ms debounce on top.

**Reproduced in Chromium filmstrip (`r0.png` + `r1.png`, `blank → retro`, 4× CPU / fast4g):**
- `516 ms`: Retro commits in system sans-serif over flat grey.
- `600 ms` (+84 ms): `Press Start 2P` swaps in, reflowing `"Nothing here yet"` from 1 line to 2 and shoving the sidebar buttons down.
- `800 ms` (+284 ms): First wallpaper tile layer pops in.
- `933 ms` (+417 ms): Second swirl/star wallpaper layer pops in.
- `1,133 ms` (+617 ms): Sidebar repeater wallpaper pops in. **Four separate visual pop-ins over 617 ms.**

**Fix:** Generate resolved light/dark swatch hexes in `theme-manifest.generated.ts` at build time so opening Appearance loads **zero** inactive theme JS/icons. Instead, on option `pointerenter`/`focus`/`touchstart` (and idle after open), warm the stylesheet (`media="not all"`), primary font (`document.fonts.load` with ~150 ms cap), and active-mode wallpaper images (`decode()`), and run module + stylesheet fetches in parallel on click.

---

## 15 — [P2] Buttons cross-fade with `transition-colors` while surfaces snap, burning 14.2 ms/frame for ~10 frames after paint

**Evidence:** Reproduced visually in Chromium filmstrip (`s1.png`) + measured in CDP timeline (`trace-stacks.mjs`).
**Location:** [app/app.config.ts:34](/Users/brendon/Documents/or3/or3-chat/app/app.config.ts:34), [main.css:901](/Users/brendon/Documents/or3/or3-chat/app/assets/css/main.css:901), [DashboardThemeSelector.vue:200-206](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/DashboardThemeSelector.vue:200), plus 68 `transition-colors` usages across `app/`.

Every Nuxt UI `UButton` inherits `transition-colors` (100–200 ms), and theme CSS files add another 49 `transition` declarations. During a theme switch, backgrounds and borders snap immediately while buttons animate from the old theme's colors to the new theme's colors.

- **Visually (`s1.png`, `carbon → material`):** From `443 ms` to `509 ms`, Material's rounded pill UI is painted, but the primary "Create a project" button is still Carbon's bright electric blue (`#0f62fe`) slowly fading toward Material blue through `576 ms`.
- **Performance (`trace-stacks.mjs`, `carbon → material`, 6 tabs):** Immediately after paint (`220.7 ms`, `237.3 ms`, `253.9 ms`, `270.7 ms`, `287.3 ms`, ...), Blink executes **`14.0–14.6 ms` of `UpdateLayoutTree` on 1,852 elements every single 16.6 ms frame** — burning **86% of the main-thread frame budget** for the entire transition duration!

**Fix:** Set `document.documentElement.setAttribute('data-theme-switching', '')` right before synchronous commit with a global `[data-theme-switching] *, [data-theme-switching] *::before, [data-theme-switching] *::after { transition: none !important; }`, and remove it two `requestAnimationFrame`s later. Hover transitions stay intact; theme switches become crisp and drop the post-paint frame storm to zero.

---

## 16 — [P2] No pending state, no error feedback, and `setActiveTheme()` swallows failures as `void`

**Evidence:** Reproduced live in Chromium (`failures2.mjs` Test 5; `failures.mjs` Tests 1–2).
**Location:** [DashboardThemeSelector.vue:19-31,149-152](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/DashboardThemeSelector.vue:19), [90.theme.client.ts:451,476-483,497-508](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:451), [pages/admin/themes.vue:398-409](/Users/brendon/Documents/or3/or3-chat/app/pages/admin/themes.vue:398).

Reproduced live with a 1,500 ms delayed Carbon stylesheet (`failures2.mjs` Test 5): 700 ms after clicking Carbon, **`busy: null, pressed: 'false', disabled: false, buttonMarkupChanged: false`**. The click gives zero visual acknowledgment. If the stylesheet fails (`failures.mjs` Test 2), `setActiveTheme()` returns `undefined` with a dev-only `console.warn` and **zero toasts** — meaning the `try / catch` toast handler in `pages/admin/themes.vue:398–408` is completely unreachable dead code.

**Fix:** Have `setActiveTheme()` return a structured result (`{ status: 'applied' | 'superseded' | 'failed', error? }`), display `aria-busy` + subtle pending indicator on the clicked theme card after ~100 ms, and surface a user-facing toast on failure.

---

## 17 — [P2] Superseded switches leave losing stylesheets enabled, and `retro`'s 5 unscoped selectors leak into 4 other themes

**Evidence:** Reproduced live in Chromium across all 5 other themes (`failures.mjs` Test 3 & `verify-more.mjs` Test 4).
**Location:** [90.theme.client.ts:489-530](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:489), [retro/styles.css:1107-1113,1200-1210](/Users/brendon/Documents/or3/or3-chat/app/theme/retro/styles.css:1107).

`loadThemeStylesheets()` appends a live enabled `<link rel="stylesheet">` *before* the transaction wins. If a faster switch supersedes it (`90.theme.client.ts:510` `if (!canCommit()) return;`), or a sibling CSS fails, the losing theme's stylesheet is **never disabled** — and the winning switch only disables `previousThemeName`, not other in-flight losers.

Meanwhile, `retro/styles.css` has **5 unscoped top-level selectors** (`.cm-assistant`, `.cm-user`, `.sb-bottom-border`, `#nav-pages-section`, `.sidebar-scroll`).

**Reproduced live (`verify-more.mjs` Test 4):** Click `retro` (500 ms delayed CSS) → 150 ms later click `blank` → `enabledSheets` becomes **`['blank', 'retro']`** (and stays polluted even as you later switch to `carbon`, `liquid-glass`, and `material`). On **all four** of `blank`, `carbon`, `liquid-glass`, and `material`, Retro's unscoped `#nav-pages-section` visibly mutates computed `justifyContent` from `normal` to `center` until the user explicitly selects Retro and switches away from it.

**Fix:** Stage new `<link>` tags with `media="not all"`, enable them only inside the winning synchronous commit, deactivate/remove losing staged links whenever `!canCommit()` or on sibling failure, and scope Retro's 5 selectors with `:where([data-theme='retro'])`.

---

## 18 — [P2] Cancelled dark/light `applyMergedTheme` permanently leaves the wrong inline colors on `<html>`

**Evidence:** Reproduced via in-memory probe against real `applyMergedTheme()`.
**Location:** [apply-merged-theme.ts:133-189](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:133).

`applyMergedTheme()` writes typography, shape, density, elevation, colors, and chat attributes synchronously to `document.documentElement.style` (lines 150–167), then `await`s background resolution (line 178), and only updates `lastAppliedState` at line 188 *after* the await succeeds.

**Reproduced:**
1. Commit `light` (`primary = #abcdef`) → `lastAppliedState.colors` records `#abcdef`.
2. Start `dark` (`primary = #012345`, delayed `internal-file://` background) → synchronously writes `--md-primary: #012345` to `<html>`, then suspends on background await.
3. Cancel `dark` and return to `light` (`#abcdef`) → compares `nextState.colors` (`#abcdef`) against `lastAppliedState.colors` (`#abcdef`), sees them equal, and **skips calling `applyColorOverrides()`!**
4. Delayed dark background resolves, sees `!shouldCommit()`, and exits. **`--md-primary` stays stuck at `#012345` (dark's color) in light mode permanently.**

**Fix:** Either resolve async background tokens *before* mutating any DOM styles so the entire DOM write is one synchronous commit, or update `lastAppliedState` per section immediately when each section actually mutates the DOM.

---

## 19 — [P2] The "Backgrounds" master toggle (`backgrounds.enabled = false`) does not disable backgrounds or gradients

**Evidence:** Reproduced via in-memory probe against real `applyMergedTheme()` / `buildMergedBackgrounds()`.
**Location:** [BackgroundLayersSection.vue:288-290](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/BackgroundLayersSection.vue:288), [apply-merged-theme.ts:365,411-466,525-562](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:525).

The UI master toggle sets `overrides.backgrounds.enabled = false`. Yet `buildMergedBackgrounds()` (lines 540–562) merges user `content.base`, `content.overlay`, and `sidebar` URLs, opacities, sizes, and repeats **without ever checking `overrides.backgrounds.enabled`**! Lines 451–466 also apply `headerGradient` and `bottomNavGradient` overrides unconditionally. Only background solid colors, missing-image substitution, and `data-custom-sidebar-background` actually check `.enabled`.

**Reproduced:** Passing `{ backgrounds: { enabled: false, content: { base: { url: 'custom.png' } } } }` still wrote `--app-content-bg-1: url("custom.png")` to `<html>`.

**Fix:** Guard `buildMergedBackgrounds()` and gradient display overrides on `overrides.backgrounds?.enabled !== false` (retaining saved layer settings so re-enabling restores them).

---

## 20 — [P2] Revoking a shared background file hash blanks the active mode indefinitely

**Evidence:** Reproduced via in-memory probe against real `backgrounds.ts` + `apply-merged-theme.ts`.
**Location:** [useUserThemeOverrides.ts:178-189,262-287](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useUserThemeOverrides.ts:178), [backgrounds.ts:45-54,104-111](/Users/brendon/Documents/or3/or3-chat/app/core/theme/backgrounds.ts:45), [apply-merged-theme.ts:144-176](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:144), [useResolvedThemeAsset.ts:12-20](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useResolvedThemeAsset.ts:12).

When a user changes or resets one background slot (or applies a preset), `invalidateChangedBackgrounds()` calls `invalidateBackgroundToken(hash)` even if another slot or the other color mode still references the same file hash. `revoke()` explicitly overwrites matching live CSS variables with `'none'` (`backgrounds.ts:50`). Because `applyMergedTheme()`'s `backgrounds` signature hashes only `[owner.generation, owner.user, overrides.backgrounds]` — with **no token-invalidation revision** — re-applying the active mode sees an unchanged signature and skips re-resolving the token.

**Reproduced:** Resolve a stored image, invalidate its hash, re-apply identical active preferences → CSS property remains `'none'` indefinitely.

**Fix:** Reference-count or scan all active slots across both `light` and `dark` before revoking a hash, and bump an invalidation revision included in both `applyMergedTheme`'s signature and `useResolvedThemeAsset`.

---

## 21 — [P2] Background layout controls disagree with the renderer

**Evidence:** Reproduced via in-memory probe against real `apply-merged-theme.ts` + `backgrounds.ts`.
**Location:** [BackgroundLayersSection.vue:82-90,248-277](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/BackgroundLayersSection.vue:248), [apply-merged-theme.ts:627-640](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:627), [backgrounds.ts:171-180](/Users/brendon/Documents/or3/or3-chat/app/core/theme/backgrounds.ts:171), [background-image-library.ts:30-35](/Users/brendon/Documents/or3/or3-chat/app/core/theme/background-image-library.ts:30), [appearance-tools.ts:275-278](/Users/brendon/Documents/or3/or3-chat/app/utils/chat/appearance-tools.ts:275).

1. `convertLayerToThemeFormat()` writes `size: '80px'` when `fit: false`, **without clearing the inherited `fit` property** merged from the base theme. `determineSize()` (`backgrounds.ts:176`) checks `if (layer.fit === 'cover') return 'cover'` *before* `layer.size`. **Reproduced:** choosing tiled `80px` over Cyberpunk's `fit: 'cover'` base still renders `cover`.
2. The settings preview renders `contain` for single-image mode while the live renderer can fall back to `150px`.
3. Clicking **"Theme pattern"** (both in settings and via the chat appearance tool) writes 3 hardcoded static asset URLs from `background-image-library.ts:30–35` instead of removing the override to restore the active theme's own background.

**Fix:** Clear `fit` when `sizePx` is chosen (use one shared layout normalizer across preview, settings, chat tools, and renderer), and make "Theme pattern" clear the user layer override so the active theme's real base layer shines through.

---

## 22 — [P2] Debounced appearance controls drop concurrent layer edits and write into the wrong light/dark mode

**Evidence:** Traced in code.
**Location:** [BackgroundLayersSection.vue:222-230](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/BackgroundLayersSection.vue:222), [TypographySection.vue:99-111,130-158](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/TypographySection.vue:99), [ShapeSection.vue:79-85](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/ShapeSection.vue:79), [ColorPaletteSection.vue:604-624](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/ColorPaletteSection.vue:604), [useUserThemeOverrides.ts:253-260](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useUserThemeOverrides.ts:253).

- `BackgroundLayersSection` shares one 70 ms debounce timer per property across all three layers (content base, overlay, sidebar), so adjusting a second layer within 70 ms silently cancels the first layer's pending save.
- `TypographySection`, `ShapeSection`, and `ColorPaletteSection` (150 ms) call `overrides.set(...)` inside the timer callback, which resolves `store.activeMode.value` *at fire time* — toggling light/dark before the timer expires writes your edit into the wrong mode.
- `TypographySection`'s font-size watcher also fails to reset its displayed value when switching to a mode with no font-size override.

**Fix:** Key debounce timers by `(area, property)`, capture `(targetMode, workspaceGeneration)` at input time, add a mode-explicit `setForMode(mode, patch)`, and flush/cancel timers on mode or workspace change.

---

## 23 — [P2] Template palette defaults get persisted as permanent user snapshots and ignore later revisions

**Evidence:** Traced in code.
**Location:** [useUserThemeOverrides.ts:105-110,262-273,300-309](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useUserThemeOverrides.ts:300), [94.workspace-template-appearance.client.ts:31-39,56-68](/Users/brendon/Documents/or3/or3-chat/app/plugins/94.workspace-template-appearance.client.ts:31).

`setWorkspacePalette(workspace, appearance)` starts with `if (store.templateWorkspace === workspace) return;`. Consequently, when a workspace template updates its appearance defaults (via `workspace-template-appearance-revision`), the updated palette is completely ignored — and if the template removes its appearance on refresh, `changed` is false so the old palette stays stuck. On initial load, the seeded template palette is persisted into `localStorage` as though the user authored it, so future template updates never reach existing users, and "Reset" resets to generic empty overrides rather than the workspace template baseline.

**Fix:** Keep template baseline + revision separate from user deltas in storage; recompute when the appearance revision changes; and reset back to the template baseline in template workspaces.

---

## 24 — [P2] Unguarded `localStorage` writes mid-commit and unguarded `decodeURIComponent` in `readCookie` can half-switch the app or throw on boot

**Evidence:** Traced in code.
**Location:** [90.theme.client.ts:236-247,297-325,514-582](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:514), [theme-core.ts:192-207](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-core.ts:192).

In `setActiveTheme()`, lines 515–533 disable the previous stylesheet and flip `activeTheme.value = target`, and then line 543 calls an unguarded `localStorage.setItem(activeThemeStorageKey, target)`. If storage is full (`QuotaExceededError`) or blocked (strict privacy / embedded context), the function throws **mid-commit** — leaving the old stylesheet disabled, `activeTheme` flipped, and **icon registry, `appConfig`, `data-theme`, CSS variables, `activeComponents`, and `resolversVersion` all left on the old theme**! The light/dark setter (`90.theme.client.ts:320–325`) has the exact same ordering bug, and initial `localStorage.getItem` calls at lines 237/247 are also unguarded. Meanwhile, `readCookie()` (`theme-core.ts:202`) runs raw `decodeURIComponent()` without `try/catch`, so a malformed `%` cookie value crashes both SSR and client theme plugin initialization.

**Fix:** Complete the entire visual DOM/reactive commit before running best-effort persistence wrapped in `try/catch`, and wrap `decodeURIComponent` in `readCookie()` with a safe fallback.

---

## 25 — [P2] Legacy `localStorage.activeTheme` migration is re-armed on every single switch

**Evidence:** Traced in code.
**Location:** [useThemeSelection.ts:38-49,84-106](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:38), [90.theme.client.ts:543](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:543).

`useThemeSelection.ts` deletes global `localStorage.activeTheme` during "one-time" migration — *before* awaiting `setKvByName()` (so a failed write loses the preference completely). Then `90.theme.client.ts:543` writes `localStorage.setItem('activeTheme', target)` right back on every ordinary theme switch. Any newly created or empty workspace DB then triggers `migrateFromLocalStorage()` and imports another workspace's theme as its own KV selection.

**Fix:** Stop writing the deprecated global `activeTheme` key from `90.theme.client.ts` (SSR already uses `or3_active_theme` cookie), and delete the legacy key only *after* `setKvByName()` succeeds.

---

## 26 — [P2] Nine hidden action-icon preloads × 6 tabs (`:key="name"`) destroy and recreate 54 icon subtrees every switch

**Evidence:** Measured live in `var/count` (`count.mjs --tabs 6`) + traced across Retro/Cyberpunk icon maps.
**Location:** [ChatContainer.vue:29-31](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:29), [useChatMessageSharedTheme.ts:84-118](/Users/brendon/Documents/or3/or3-chat/app/composables/chat/useChatMessageSharedTheme.ts:84).

Even on `retro → cyberpunk` (where the composer does *not* remount!), our component-counter production build (`var/count`, port 3978) recorded **162 mounts and 162 unmounts**: `NuxtIconCss: 54`, `NuxtIcon: 54`, `UIcon: 54`.

Why exactly 54? Every mounted `ChatContainer` (all 6 cached tabs!) renders:
```vue
<div v-if="actionIconClasses.size" hidden aria-hidden="true">
    <UIcon v-for="[name] in actionIconClasses" :key="name" :name="name" />
</div>
```
Between `retro` and `cyberpunk`, **9 of the 10** message-action icons change names (`pixelarticons:copy → carbon:copy`, etc.). **9 × 6 tabs = 54** destroyed and recreated 3-component subtrees (`UIcon → NuxtIcon → NuxtIconCss`) on every switch — even though `@nuxt/icon`'s CSS component (`node_modules/@nuxt/icon/dist/runtime/components/css.js:61–100`) already watches `props.name` and deduplicates installed CSS selectors globally!

**Fix:** Hoist the hidden action-icon CSS installer to a single app-level component (1× instead of 6×) and key by stable semantic token (not resolved glyph name) so instances update in place instead of unmounting/remounting.

---

## 27 — [P2] `replaceReactiveObject`, monolithic `iconRegistry` cache, and `v-theme` fan out 450–506 component updates across hidden tabs

**Evidence:** Measured live in `var/count` (`count.mjs --tabs 6`) + `var/both` ablation + icon/config diff.
**Location:** [theme-core.ts:137-162](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-core.ts:137), [icon-registry.ts:54-62,96-113](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/icon-registry.ts:54), [useIcon.ts:22-35](/Users/brendon/Documents/or3/or3-chat/app/composables/useIcon.ts:22), [useThemeResolver.ts:164-210](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeResolver.ts:164), [91.auto-theme.client.ts:373-388](/Users/brendon/Documents/or3/or3-chat/app/plugins/91.auto-theme.client.ts:373).

On every theme switch with 6 tabs open, `var/count` recorded **444–506 component updates** (on top of **396–414 mounts/unmounts** when composers swap):
- `replaceReactiveObject()` (`theme-core.ts:159`) unconditionally calls `target[key] = cloneDeep(value)` on every array and leaf even when structurally identical (our 1-line equality guard in `var/both` cut `carbon → material` 4× CPU revisit time from **959 ms → 750 ms**).
- `iconRegistry.rebuildCache()` replaces one monolithic `shallowRef` holding all 336 tokens, invalidating every single one of the **596 `useIcon()` calls across 124 files** even when a token resolved to the exact same glyph.
- `useThemeOverrides()` discards each component's `WeakMap` cache on theme change and returns fresh object references even for `{}` empty overrides (giving zero switch-back hits).
- `91.auto-theme.client.ts:373–388`'s shared watcher iterates every mounted `v-theme` element (including in hidden tabs), clears `entry.props = undefined`, and re-resolves everything.

**Fix:** Keep leaf equality checks in `replaceReactiveObject()`, intern empty/identical `RuntimeResolver` prop objects (and retain per-theme cache across revisits), share per-token computeds in `useIcon()`, and defer `v-theme` / `useThemeOverrides` re-application for inactive cached panes until activated.

---

## 28 — [P2] `ToolCardSlot` rereads 57 computed properties per card (twice per switch) and reads nonexistent radius token names

**Evidence:** Traced in code.
**Location:** [ToolCardSlot.vue:2-18,470-472](/Users/brendon/Documents/or3/or3-chat/app/components/chat/tool-cards/ToolCardSlot.vue:2), [tool-card-theme.ts:3-24](/Users/brendon/Documents/or3/or3-chat/app/utils/chat/tool-card-theme.ts:3), [generate-css-variables.ts:151-154](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/generate-css-variables.ts:151), [contained-view-document.ts:46,80](/Users/brendon/Documents/or3/or3-chat/shared/plugins/isolation/contained-view-document.ts:46).

1. Every registered mounted `ToolCardSlot` runs its own `getComputedStyle()` and reads **49 color tokens + 8 layout/type properties = 57 reads per card** (1,140 property reads for 20 cards) and emits a fresh object on every root mutation. Because `setActiveTheme` flips `data-theme` and then `applyMergedTheme` mutates inline `style` in a microtask, root `MutationObserver`s (`ToolCardSlot`, `widget-layout.ts:11–14`, `PortablePaneFrame.vue:283–286`, `ColorPaletteSection.vue:537–540`) can fire **twice per switch**.
2. `tool-card-theme.ts` reads `--md-border-radius-sm` and `--md-border-radius-lg`, while `generate-css-variables.ts:151–154` emits **`--md-border-radius-small`** and **`--md-border-radius-large`**. Those two reads always miss.
3. `contained-view-document.ts` writes new tokens into contained frames without removing tokens absent from the new theme.

**Fix:** Coalesce root observer work once per animation frame into one shared root-token snapshot, compare before notifying cards, fix the `-small`/`-large` variable names, and clear removed tokens on contained frames.

---

## 29 — [P2] Production ships redundant unhashed `/themes/*.css` exports, precaches them in `sw.js`, and serves `/themes/**` as immutable forever

**Evidence:** Verified in `.output/public/themes`, `.output/public/sw.js`, and `nuxt.config.ts`.
**Location:** [build-theme-css.ts:149-159](/Users/brendon/Documents/or3/or3-chat/scripts/build-theme-css.ts:149), [nuxt.config.ts:602-606](/Users/brendon/Documents/or3/or3-chat/nuxt.config.ts:602), [modules/theme-assets.ts:11-27](/Users/brendon/Documents/or3/or3-chat/modules/theme-assets.ts:11).

In production, `vite-theme-stylesheet-sync` already merges compiled selector CSS into each theme's content-hashed stylesheet (`blank.DfsgDn9w.css`, etc.), and `prepare-theme.ts:42–50` suppresses loading the standalone `/themes/<name>.css` file for all 6 built-in themes.

Yet `scripts/build-theme-css.ts` defaults to writing into `public/themes/`, which Nuxt copies straight into `.output/public/themes/` (all 6 unhashed files in our fresh clone build: `blank.css` 20 KB, `carbon.css` 18 KB, `cyberpunk.css` 7.9 KB, `liquid-glass.css` 19 KB, `material.css` 19 KB, `retro.css` 22 KB — **106 KB raw** of dead duplicates, and in the existing `.output/public/sw.js` **all emitted files are precached into every user's service worker**!). Worse, `nuxt.config.ts:602–606` serves the entire `/themes/**` prefix with `Cache-Control: public,max-age=31536000,immutable` — meaning any unversioned direct request to `/themes/<name>.css` is pinned stale for a year, and Workbox ignores `?v=<buildId>` when matching precached URLs.

**Fix:** Write inspection/CLI CSS outside `public/`, exclude unversioned selector exports from PWA precache, and apply `immutable` caching only to content-hashed filenames.

---

## 30 — [P2] Standalone `loadThemeCSS` silently succeeds on failure, lacks in-flight dedupe, and permanently blocks retries

**Evidence:** Traced in code.
**Location:** [css-selector-runtime.ts:236-269](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/css-selector-runtime.ts:236), [prepare-theme.ts:42-50](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/prepare-theme.ts:42), [vite-theme-stylesheet-sync.ts:105-111](/Users/brendon/Documents/or3/or3-chat/plugins/vite-theme-stylesheet-sync.ts:105).

Unlike `loadThemeStylesheets()`, `loadThemeCSS()` (used in dev and for selector-only / external themes):
- Has **no in-flight deduplication**: a second call while the first `<link>` is still downloading sees `existingLink` in `<head>` and resolves immediately *before* the CSS arrives.
- Resolves (`resolve()`, not `reject()`) in `onerror` **without removing the broken `<link>`**, so future activations see `existingLink`, set `disabled = false`, and permanently return success with zero styles.
- Disagrees with `vite-theme-stylesheet-sync.ts` on when standalone CSS is suppressed (build checks whether an emitted `styles.css` exists; runtime checks whether `manifestEntry.stylesheets` declares `./styles.css`, `styles.css`, or `~/theme/<dir>/styles.css` AND `name === dirName`).

**Fix:** Route standalone selector CSS through the exact same verified, deduplicated, failure-cleaning loader as `loadThemeStylesheets()`, driven by one generated asset manifest.

---

## 31 — [P2] A stylesheet failure during hydration leaves SSR and client component trees mismatched and stalls reconciliation

**Evidence:** Traced in code.
**Location:** [90.theme.server.ts:326-337,390-414](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.server.ts:326), [90.theme.client.ts:390-396,489-509,645-657](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:390).

SSR renders the page using the active theme's `activeComponents` (e.g. `blank/components/ChatInput.vue`) and `appConfig`. On the client, `activeTheme` starts at `renderedTheme`, but `activeComponents` starts at `CORE_APP_COMPONENT_DEFAULTS` (`ChatInputDropper`). If `loadThemeStylesheets` fails during the initial `await setActiveTheme(renderedTheme, undefined, false)` at line 649, it returns early at line 507 **before** calling `syncActiveComponents()`, `applyEffectiveAppConfig()`, or setting `appliedThemeName = target`.

Result: Vue hydrates core `ChatInputDropper` over SSR's `blank2-chat-shell` DOM (hydration mismatch), and `onNuxtReady` at line 652 (`if (appliedThemeName !== renderedTheme) return;`) exits early because `appliedThemeName` is still `null`, permanently skipping KV reconciliation.

**Fix:** Synchronize component map and `appConfig` for the SSR-rendered theme unconditionally before hydration, independent of stylesheet network retry state.

---

## 32 — [P2] Theme compiler accepts duplicate names and multiple defaults, writes partial manifests on failure, and symlinked installs break icon discovery

**Evidence:** Traced in code.
**Location:** [theme-compiler.ts:40-85,147-205,368-380](/Users/brendon/Documents/or3/or3-chat/scripts/theme-compiler.ts:40), [theme-install-sync.ts:58-83](/Users/brendon/Documents/or3/or3-chat/server/admin/extensions/theme-install-sync.ts:58), [theme-icon-sources.ts:83-89,111-135](/Users/brendon/Documents/or3/or3-chat/shared/config/theme-icon-sources.ts:83), [prepare-theme.ts:38-51](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/prepare-theme.ts:38).

- `theme-compiler.ts` validates each theme in isolation: two directories declaring the same `name` silently overwrite each other's CSS file and runtime `Map` entry; multiple `isDefault: true` themes only warn in dev and silently pick the first alphabetically in prod; and partial metadata can be written even when another theme fails validation.
- Installed extensions (`theme-install-sync.ts`) prefer symlinks into `app/theme/`. Compiler discovery follows symlinks, **but `shared/config/theme-icon-sources.ts:83–89` checks `Dirent.isDirectory()`**, which returns `false` for symlinks! Furthermore, the icon collector reads only top-level string entries, while the compiler flattens nested icon maps and runtime `prepare-theme.ts` skips flattening completely. A validated symlink-installed theme silently loses its bundled offline icons.

**Fix:** Enforce global uniqueness (theme names, single `isDefault`, bundled profile IDs) before atomically writing generated manifests, and share one symlink-aware discovery + icon-flattening helper across compiler, icon bundler, and runtime.

---

## 33 — [P2] Admin "Preview here" persists over your real theme, offers unbuilt themes, checks default-uninstall protection only in UI (after switching away!), and rollback deletes restored projections

**Evidence:** Traced in code.
**Location:** [pages/admin/themes.vue:134-155,375-409](/Users/brendon/Documents/or3/or3-chat/app/pages/admin/themes.vue:375), [uninstall.post.ts:37-45](/Users/brendon/Documents/or3/or3-chat/server/api/admin/extensions/uninstall.post.ts:37), [install.ts:372-391](/Users/brendon/Documents/or3/or3-chat/server/admin/extensions/install.ts:372), [theme-install-sync.ts:53-94](/Users/brendon/Documents/or3/or3-chat/server/admin/extensions/theme-install-sync.ts:53).

Four separate admin bugs in one flow:
1. **"Preview here" is not a preview:** `activateTheme()` (`admin/themes.vue:404`) calls `setActiveTheme(themeId)` with `persist = true`, permanently overwriting the admin's KV, `localStorage`, and cookie.
2. **Unbuilt extensions look previewable:** Newly installed extensions appear in the admin list before a rebuild includes them in the runtime manifest; clicking Preview passes an unknown name that sanitizes to `DEFAULT_THEME`.
3. **Default-theme uninstall guard is UI-only — and runs *after* mutating your active theme:** `uninstall.post.ts` never checks the configured branding default server-side. And in `admin/themes.vue:376–383`, if you trigger uninstall for the active default theme, lines 376–381 **first switch your active theme to `'retro'`**, and *then* line 383 throws `"Choose a different site default..."`!
4. **Broken install rollback:** When replacing a theme, `theme-install-sync.ts` deletes the old app projection before creating the new one. If sync fails, `install.ts:372–391` restores the extension backup and calls `removeSyncedThemeFromApp()` without recreating the old projection — leaving the restored theme missing from `app/theme/`.

**Fix:** Pass `persist = false` (with explicit Apply/Revert) for preview, disable preview until the theme is in `availableThemes`, enforce default-theme protection server-side (and check it *before* switching on the client), and stage/swap app projections atomically during replacement.

---

## 34 — [P2] Runtime class selector engine misses DOM additions and loses classes on Vue re-patch; external `or3-theme-cyberpunk` collides with built-in `cyberpunk`

**Evidence:** Traced in code + compiled all 7 theme definitions in memory.
**Location:** [css-selector-runtime.ts:76-88,127-212](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/css-selector-runtime.ts:127), [/Users/brendon/Documents/or3/or3-theme-cyberpunk/theme.ts:17-34](/Users/brendon/Documents/or3/or3-theme-cyberpunk/theme.ts:17), [/Users/brendon/Documents/or3/or3-theme-cyberpunk/README.md:8-25](/Users/brendon/Documents/or3/or3-theme-cyberpunk/README.md:8).

- **Scope note:** All 6 built-in themes have **0** runtime `cssSelectors.*.class` entries (across 622 selectors), so `applyThemeClasses()` exits immediately at line 127 and causes zero built-in switch cost.
- **For any third-party theme that *does* use runtime `class` selectors:** `applyThemeClasses()` processes selectors in 5 ms rAF chunks and starts its `MutationObserver` only *after* the last chunk (line 207) — so elements mounted mid-scan miss earlier selectors. The observer watches only `childList` (never `class` or other attributes), so whenever Vue patches an element's dynamic `:class`, injected theme classes vanish silently. Removal batches also scan the entire `owned` map linearly.
- **External package collision:** `/Users/brendon/Documents/or3/or3-theme-cyberpunk` declares `name: 'cyberpunk'`, version `1.0.0`, colliding directly with built-in `app/theme/cyberpunk` (while having diverged: 57 vs 59 overrides, 26 vs 45 selectors, PNG vs WebP assets, legacy `app.config.ts` vs integrated `ui`). Its README copy command targets the existing built-in directory and nests a second copy inside it.

**Fix:** Start observing before initial scan, reconcile class re-patches or deprecate runtime `class` injection in favor of scoped CSS, and archive or rename `or3-theme-cyberpunk` with explicit `themeTrust`.

---

## 35 — [P2] Declarative theme validation leaves selector strings, legacy fonts, arbitrary palette keys, and background image URLs unchecked

**Evidence:** Traced in code.
**Location:** [install.ts:328-369](/Users/brendon/Documents/or3/or3-chat/server/admin/extensions/install.ts:328), [validate-theme.ts:175-296,452-474,577-593](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/validate-theme.ts:175), [generate-css-variables.ts:189-225](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/generate-css-variables.ts:189), [build-theme-css.ts:59-72](/Users/brendon/Documents/or3/or3-chat/scripts/build-theme-css.ts:59).

*(Boundary note: admin extension install requires owner auth and is explicitly documented as privileged; this is a declarative-trust enforcement gap, not an unauthenticated RCE.)*

When installing a `declarative` theme (`themeTrust: 'declarative'`), `install.ts` parses JSON via TypeScript assertion and runs `validateTheme()`. Declaration values have some checks, **but selector keys, legacy font strings, arbitrary palette property names, and background image URLs do not receive equivalent structural validation**. A declarative theme can break out of `[data-theme="..."]` scoping via crafted selector text or inject unvetted external URLs into generated CSS/backgrounds.

**Fix:** Validate declarative themes against a strict Zod schema with parsed selector validation, strict CSS identifier allowlists for palette keys, and a centralized local-only asset URL policy.

---

# P3

## 36 — [P3] Appearance settings sidebar icons snapshot `useIcon(...).value` at setup and stay stuck on the old theme forever

**Evidence:** Traced in code.
**Location:** [ThemePage.vue:92-123](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/ThemePage.vue:92), [BackgroundLayersSection.vue:188](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/BackgroundLayersSection.vue:188).

In the **Theme Settings page itself** — the exact screen where users click through themes — `ThemePage.vue:92–123` builds its navigation tabs with:
```ts
const sections = [
    { id: 'theme', label: 'Theme', icon: useIcon('ui.sparkles').value },
    { id: 'colors', label: 'Colors', icon: useIcon('ui.view').value },
    ...
];
```
Unwrapping `.value` once during `setup()` breaks reactivity completely. All 6 Appearance section icons (and `BackgroundLayersSection.vue:188`) stay frozen on whichever theme was active when you opened Settings — switching from `retro` to `carbon` leaves pixel-art icons staring at you inside Carbon's own theme picker.

**Fix:** Compute `sections` inside `computed(() => [...])` (or store the computed refs) so icons actually update when you switch themes.

---

## 37 — [P3] `v-theme` directive restores stale pre-Vue inline style snapshots and passes camelCase property names to `setProperty()`

**Evidence:** Traced in code.
**Location:** [91.auto-theme.client.ts:242-261,303-312](/Users/brendon/Documents/or3/or3-chat/app/plugins/91.auto-theme.client.ts:242).

`applyToElement()` records the element's previous inline styles/attributes and unconditionally restores those old snapshots before reapplying. If Vue updated an element's `:style` binding in the meantime, `restoreDomTheme()` clobbers Vue's newer value back to the stale pre-mount value. Additionally, line 310 passes raw keys straight into `el.style.setProperty(property, value)`, silently failing on camelCase CSS properties (like `borderRadius`) that the theme compiler otherwise accepts.

**Fix:** Only restore a property if its current DOM value still matches the directive's last applied value, and kebab-case property names before calling `setProperty()`.

---

## 38 — [P3] Redundant SSR/hydration `appConfig` replacement over `{}` payload, double override sorting, and preparing disabled cookie themes before rejecting them

**Evidence:** Traced in code.
**Location:** [90.theme.server.ts:86-107,217-244,289-294,329-332](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.server.ts:86), [90.theme.client.ts:105-116](/Users/brendon/Documents/or3/or3-chat/app/plugins/90.theme.client.ts:105), [runtime-compile.ts:46-51](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/runtime-compile.ts:46), [runtime-resolver.ts:95-103](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/runtime-resolver.ts:95).

- All 6 built-ins have no separate `app.config.ts`, so stripping `icon` in `recordInitialAppConfigPatch` serializes `{}` into the SSR payload. `90.theme.client.ts:108–116` sees truthy `{}` and runs a full `computeEffectiveAppConfig` + `replaceReactiveObject` clone/walk on hydration for nothing.
- `compileThemeDefinition` sorts overrides by specificity, and `RuntimeResolver` copies and sorts the exact same array again on construction; `compile-theme.ts` also recompiles and freezes per server request instead of sharing immutable compiled artifacts per build.
- `90.theme.server.ts:240–244` loads and registers SSR modulepreload hints for a disabled cookie theme *before* `setActiveTheme()` rejects it at line 292.

**Fix:** Omit empty `{}` payload patches, check `disabledThemes` before loading `initialTheme` on SSR, cache immutable compiled themes at module scope in prod, and remove the redundant sort.

---

## 39 — [P3] `SavedThemes.vue` re-parses and re-serializes the full two-mode appearance state once per preset candidate

**Evidence:** Traced in code.
**Location:** [SavedThemes.vue:160-166](/Users/brendon/Documents/or3/or3-chat/app/components/dashboard/theme/SavedThemes.vue:160), [saved-themes.ts:116-121](/Users/brendon/Documents/or3/or3-chat/app/core/theme/saved-themes.ts:116).

To highlight which saved preset matches the live appearance, `SavedThemes.vue` loops over presets and calls `saved-themes.ts` which normalizes and `JSON.stringify`s the entire current two-mode (`light` + `dark`) state from scratch on every single matching-base candidate.

**Fix:** Normalize and fingerprint the current live appearance once per reactive change and compare cached preset fingerprints.

---

## 40 — [P3] Contrast-only root class changes bypass background dimming, and dark variable selectors miss dark contrast classes

**Evidence:** Traced in code.
**Location:** [useUserThemeOverrides.ts:81-86,222-229](/Users/brendon/Documents/or3/or3-chat/app/core/theme/useUserThemeOverrides.ts:81), [apply-merged-theme.ts:137-138,564-574](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:564), [generate-css-variables.ts:216-218](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/generate-css-variables.ts:216).

`useUserThemeOverrides`'s root class `MutationObserver` checks only `detectModeFromHtml()` (`light` vs `dark`), ignoring transitions like `light → light-high-contrast`. So `applyMergedTheme`'s `reducePatternsInHighContrast` opacity clamp (0.04) never runs until something else triggers a re-apply. Meanwhile, `generate-css-variables.ts:216–218` scopes dark variables to `.dark` without covering `dark-high-contrast` / `dark-medium-contrast` unless `.dark` is also present.

**Fix:** Track effective contrast class alongside `activeMode` in the observer, and align dark variable selectors with all supported `THEME_CLASSES`.

---

## 41 — [P3] `validate-theme.ts` rejects `oklch(...)` in Node while accepting numeric `123`; selector attribute operators for `data-id`/`data-context` are silently ignored

**Evidence:** Reproduced via in-memory Node probe + traced in code.
**Location:** [validate-theme.ts:92-120,601-676](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/validate-theme.ts:92), [generate-css-variables.ts:174-185](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/generate-css-variables.ts:174), [compiler-core.ts:98-119](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/compiler-core.ts:98), [runtime-resolver.ts:283-291,347-352](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/runtime-resolver.ts:283).

- `validate-theme.ts` advertises OKLCH support, yet in Node (where `CSS.supports` is absent), its fallback **rejects `oklch(60% 0.1 240)`** while **accepting numeric `primary: 123`** (which `generate-css-variables.ts` then silently drops!).
- `compiler-core.ts:98–119` parses `[data-id^="chat."]` / `[data-context*="side"]` and silently discards the operator, turning them into exact equality checks. `runtime-resolver.ts:348` (`if (!matcher.value) return false;`) also rejects valid empty-string attribute matchers (`[data-foo=""]`).

**Fix:** Use one deterministic CSS color validator across Node and browser (requiring string palette values), reject unsupported operators on `data-id`/`data-context` at compile time, and check `matcher.value === undefined` instead of `!matcher.value`.

---

## 42 — [P3] Semantic `success`/`warning` aliases apply only to user overrides, not base themes

**Evidence:** Traced in code.
**Location:** [design-token-registry.ts:42-43,109-115](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/design-token-registry.ts:109), [apply-merged-theme.ts:305-318](/Users/brendon/Documents/or3/or3-chat/app/core/theme/apply-merged-theme.ts:305), [nuxt-ui-map.css:15-21](/Users/brendon/Documents/or3/or3-chat/app/assets/css/nuxt-ui-map.css:15), [cyberpunk/theme.ts:86-87](/Users/brendon/Documents/or3/or3-chat/app/theme/cyberpunk/theme.ts:86).

`applyMergedTheme()` emits `COLOR_TOKEN_ALIASES` for `success`/`warning` when user overrides are enabled, while `generate-css-variables.ts` only emits canonical `--md-*` variables. `nuxt-ui-map.css:15–21` reads the extended variable names, so themes like Cyberpunk that declare base semantic colors can fail to tint generic Nuxt UI controls.

**Fix:** Emit `COLOR_TOKEN_ALIASES` from `generate-css-variables.ts` too (unless explicitly overridden by the theme's extended tokens).

---

## 43 — [P3] Workspace-profile startup race (`10` before `92`) and teardown registered on an unsupported `app:beforeUnmount` hook

**Evidence:** Traced in code.
**Location:** [10.workspace-profiles.client.ts:35-58](/Users/brendon/Documents/or3/or3-chat/app/plugins/10.workspace-profiles.client.ts:35), [92.workspace-profile-theme.client.ts:17-54](/Users/brendon/Documents/or3/or3-chat/app/plugins/92.workspace-profile-theme.client.ts:17).

Plugin `10.workspace-profiles.client.ts` starts loading saved workspace profile selection *before* plugin `92.workspace-profile-theme.client.ts` registers theme-bundled profiles from `GENERATED_THEME_METADATA` (harmless today only because no built-in currently ships a bundled profile, but a ticking bomb the first time one does). Both plugins also cast `nuxtApp.hook` through `unknown` to register cleanup on `'app:beforeUnmount'`, a hook the installed Nuxt runtime never emits (`91.auto-theme.client.ts:389` correctly uses `nuxtApp.vueApp.onUnmount`).

**Fix:** Register validated metadata profiles before loading workspace profile selection, and use `nuxtApp.vueApp.onUnmount` for cleanup.

---

## 44 — [P3] `liquid-glass/behavior.ts` interleaves geometry reads and DOM/style writes across lenses

**Evidence:** Traced in code + seen in baseline CPU profile (`BiepopF9.js:1:2385`, `14.3 ms`).
**Location:** [liquid-glass/behavior.ts:27-98](/Users/brendon/Documents/or3/or3-chat/app/theme/liquid-glass/behavior.ts:27).

Inside its lens-update loop, `liquid-glass/behavior.ts` reads `offsetWidth`, `offsetHeight`, and `getComputedStyle(el).borderTopLeftRadius`, then immediately calls `replaceChildren()` on the SVG filter and mutates inline `--lg-lens` style on `el` before looping to measure the next lens — causing read-write-read layout thrashing across every glass surface (partially mitigated by its 80 ms debounce and hidden-pane skip).

**Fix:** Split the loop into a read pass (collect all lens geometries first) followed by a write pass (update SVGs and inline `--lg-lens` variables).

---

## 45 — [P3] `trusted-ui-kit.ts` freezes the outer API while exposing writable `activeTheme` and `activeComponents` refs

**Evidence:** Traced in code.
**Location:** [trusted-ui-kit.ts:31-37](/Users/brendon/Documents/or3/or3-chat/app/composables/plugins/trusted-ui-kit.ts:31).

`trusted-ui-kit.ts` freezes the returned object, yet passes through the raw writable `activeTheme` and `activeComponents` refs. Any trusted extension writing `.value` directly bypasses `setActiveTheme()` and leaves CSS, `appConfig`, icons, and persistence out of sync.

**Fix:** Wrap both refs in `readonly(...)`.

---

## 46 — [P3] Empty-chat backdrop remounts via `:key`, and chat scroll jumps by up to -403/+366 px across switches

**Evidence:** Reproduced live in Chromium (`real.mjs` 1-tab & 6-tab runs) + code trace.
**Location:** [ChatContainer.vue:21-28](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:21), [or3-scroll](/Users/brendon/Documents/or3/or3-chat/app/components/chat/ChatContainer.vue:32).

- On an empty chat, `ChatContainer.vue:23` puts `:key="emptyTheme.activeTheme.value"` on `<WorkspaceChatHomeBackdrop>`, forcing full teardown/remount of the backdrop component and image elements on every theme switch (even back to a theme whose image was already decoded).
- In populated chats (`real.mjs`), switching themes shifts `.chat-message-list` `scrollTop` by **`+152 px` (`blank → carbon`)**, **`-51 px` (`carbon → material`)**, **`-64 px` (`material → liquid-glass`)**, **`+366 px` (`liquid-glass → retro`)**, and **`-403 px` (`retro → blank`)** as composers collapse to height `0` during remount and jump between 49 px / 56 px / 114 px.

**Fix:** Remove `:key="emptyTheme.activeTheme.value"` and let `<WorkspaceChatHomeBackdrop>` react to its props; fixing Finding 01 eliminates the height-0 collapse, and anchoring bottom-followed scroll after theme-driven composer height changes prevents jumping away from the latest message.

---

## 47 — [P3] Dead code, misleading comments, non-runtime "runtime" tests, and 59 duplicated selectors between `blank` and `carbon` composers

**Evidence:** Verified via `rg` and file diff.
**Location:**
- Root [or3-chat/app.config.ts](/Users/brendon/Documents/or3/or3-chat/app.config.ts) is never loaded (`.nuxt/app.config.mjs` imports only `app/app.config.ts`).
- [theme-core.ts:89](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/theme-core.ts:89) `recursiveUpdate` has no callers besides itself.
- [activation-transaction.ts:30](/Users/brendon/Documents/or3/or3-chat/app/theme/_shared/activation-transaction.ts:30) `supersede()` has zero callers (and would actually be useful for Fixing Finding 05!).
- [useThemeSelection.ts:156](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:156) `selectionSource` is never read anywhere.
- [useThemeSelection.ts:178](/Users/brendon/Documents/or3/or3-chat/app/composables/useThemeSelection.ts:178) `getThemeSelectionSync` has zero importers, yet is publicly documented at `public/_documentation/themes/api-reference.md:620` (update docs before removing).
- [useIcon.ts:32-33](/Users/brendon/Documents/or3/or3-chat/app/composables/useIcon.ts:32) claims the registry uses a reactive `Map` for per-theme tracking; it uses a plain `Map` + monolithic `shallowRef`.
- [plugins/__tests__/theme-runtime.test.ts](/Users/brendon/Documents/or3/or3-chat/app/plugins/__tests__/theme-runtime.test.ts) tests selector parsing, not `90.theme.client.ts` (zero unit tests import `90.theme.client.ts`, which is why Findings 05, 07, 10, 12, 13, 17, 24, and 31 all slipped through).
- [blank/components/ChatInput.vue](/Users/brendon/Documents/or3/or3-chat/app/theme/blank/components/ChatInput.vue) and [carbon/components/ChatInput.vue](/Users/brendon/Documents/or3/or3-chat/app/theme/carbon/components/ChatInput.vue) share **59 of 62/64 CSS selectors** copy-pasted verbatim (along with `material` and `liquid-glass`, which copy the same ~400-line iOS caret & multiline pill stylesheet 4 times).

---

## What is already good (and false alarms we explicitly ruled out)

To keep the signal clean, here is what held up under real testing and should **not** be rewritten or falsely blamed:

- **Atomic synchronous commit window (`90.theme.client.ts:510–586`):** Disabling the previous stylesheet, flipping `data-theme`, injecting CSS variables, updating `iconRegistry`, and bumping `resolversVersion` happen with zero `await`s between them.
- **No double CSS download for built-in themes in production:** `prepare-theme.ts:42–50` suppresses the standalone `/themes/<name>.css` load for all 6 built-ins because `vite-theme-stylesheet-sync` already merges compiled selector rules into the hashed stylesheet. (The redundant unhashed files are a build/precache waste — Finding 29 — not a double runtime parse.)
- **No `css-selector-runtime` `MutationObserver` overhead on built-ins:** All 622 built-in selectors have zero runtime `class` entries, so `applyThemeClasses()` exits early at line 127.
- **`theme-behavior.ts` cancellation & cleanup:** Generation guards, `AbortController`, reverse-order cleanups, late-cleanup execution, and source-directory path restriction are solid.
- **`backgrounds.ts` in-flight promise ownership:** Checking `owner.current()` and `cache.get(hash) === pending` avoids blob leaks on aborted reads.
- **Per-theme chunks & asset preload suppression (`nuxt.config.ts:1141–1258`):** Grouping `theme.ts` + `icons.config.ts` + icon bundle into one `theme-<name>` chunk and disabling double-downloading CSS preloads were smart optimizations.
- **The 140-request burst during the first `blank → carbon` benchmark window (`BnUU7lLy.js`):** Checked the actual emitted chunks — those were deferred chat tool registration chunks (`registerAppearanceTools` / `registerWorkspaceTemplateTools`) firing on idle ~2 s after boot, **not** Carbon theme assets.
- **`liquid-glass/styles.css` duplicate keyframes:** Intentional mobile overrides without `backdrop-filter`.
- **Marketplace theme hooks:** `marketplace.client.ts` registers dashboard pages only; no separate theme activation hook bypasses the reviewed install/build pipeline.

---

## Remediation verification (2026-12-21, worktree `fix/theme-review-20261221`)

All **46 in-repo `or3-chat` findings** are implemented and checked off (`[x]`), plus the `or3-chat` runtime class selector half of Finding **34** (the external `/Users/brendon/Documents/or3/or3-theme-cyberpunk` repository collision remains outside this `or3-chat` worktree). Root `app.config.ts` (Finding **47**) was retained intentionally because `shared/cloud/wizard/ui-build.ts` imports it for the standalone setup wizard.

### Measured before vs. after (production build, 6 open chat tabs × 40 rich messages, Chromium)

| Metric | Baseline (`3977`) | Fixed worktree (`3985`) | Delta |
| --- | ---: | ---: | ---: |
| **1× CPU revisit avg `flipMs`** | `154.6 ms` | **`30.0 ms`** (`apiMs 10–14 ms`) | **-80.6% (5.2× faster)** |
| **1× CPU worst revisit (`carbon→material`)** | `223 ms` | **`35 ms`** | **-84.3% (6.4× faster)** |
| **1× CPU cold 1st visit (`blank→carbon` / `carbon→material`)** | `264 ms` / `254 ms` | **`67 ms` / `46 ms`** | **-75% / -82%** |
| **1× CPU long tasks (>50 ms)** | Repeated every switch | **`0` across all 12 switches** | **-100%** |
| **1× CPU revisit avg `maxFrameGapMs`** | ~150+ ms | **`19.0 ms`** | **~1 frame @ 60 fps** |
| **4× CPU revisit avg `flipMs`** | `606.6 ms` | **`117.1 ms`** (`apiMs 35–53 ms`) | **-80.7% (5.2× faster)** |
| **4× CPU worst revisit (`carbon→material`)** | `938 ms` | **`132 ms`** | **-85.9% (7.1× faster)** |
| **4× CPU cold 1st visit (`blank→carbon` / `carbon→material`)** | `1,118 ms` / `1,070 ms` | **`184 ms` / `171 ms`** | **-84% (6.1–6.3× faster)** |
| **Composer blank frames (1× / 4×)** | `7` / `11` | **`0` / `0`** | **-100%** |
| **Composer remounts** | `6/7` | **`0/7`** | **-100%** |

### Additional checks run on the fixed worktree
- **Vitest (post-cleanup focused suite):** `70/70` test files passed (`728/728` tests, `0` failures, `0` skipped) covering `app/theme`, `app/core/theme`, theme/directive/profile plugins, composables, chat composer & attachments, `WorkspaceTabBar`, dashboard theme editors, admin themes & extension install/uninstall, `contained-view-document`, `build-theme-css`, `theme-compiler`, `pwa-cache`, `theme-icon-consumers`, and `nuxt-config-cache`.
- **Theme validation:** `npx tsx scripts/cli/validate-theme.ts` — `6/6` themes pass with `0` errors, `0` warnings; `theme-manifest.generated.ts` regenerated with light & dark swatches.
- **Typecheck:** `npx nuxi prepare && npx nuxi typecheck` — passed with `0` errors across the full repository.
- **Production build:** `npx nuxi build` (cloud features off) — succeeded cleanly (`Client 23.3s`, `Server 5.4s`, `Nitro 21.6s`); `.output/public/themes/` and `sw.js` contain only the 6 content-hashed stylesheets (zero unhashed duplicates and zero `composer-styles` chunk).
- **Live Chromium regression probes (`verify-fixed.mjs` / `verify-fixed2.mjs`):**
  - Composer DOM node identity and `"Message input"` focus preserved across all 6 built-in themes (`sameDom: true`); `Cmd+Z` after cycling all 6 themes undid only `"second words"`, leaving `"first words"`.
  - All 6 parsed CSSOM stylesheets retained (`allHaveSheet: true`).
  - Cross-tab override edits preserved (`#ff00aa` intact after Tab B switched themes).
  - Aborted JS chunk on `retro → carbon` returned `{ ok: false, status: 'failed', activeTheme: 'retro' }` and kept `retro` in DOM, cookie, and KV.
  - Migrated KV theme (`carbon`) survived default theme change (`previousDefaultTheme = 'retro'`) with legacy `localStorage.activeTheme` remaining deleted.
  - Superseded `retro → carbon` switch returned `superseded` for `retro` and left only `carbon`'s stylesheet active.
  - Appearance picker rendered all 18 swatch dots immediately from generated metadata, prewarmed hovered/idle themes, showed `aria-busy="true"` during slow switches, updated sidebar icons (`i-blank-solar:eye-linear` → `i-pixelarticons:eye`), and displayed an error toast on failed stylesheet load while keeping the active theme.
- **Untested / remaining scope:** Live cloud auth/sync/workspace-template server flows, Windows filesystem symlink/junction rollback paths, full Playwright E2E suite, and the external `/Users/brendon/Documents/or3/or3-theme-cyberpunk` repository collision (Finding 34).
