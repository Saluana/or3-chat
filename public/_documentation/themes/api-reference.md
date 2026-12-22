# Theme reference

Reference for the current OR3 theme system API, types, and tooling.

## ThemeDefinition

Trusted-code definitions live in `app/theme/<theme>/theme.ts` and use
`defineTheme()` from `app/theme/_shared/define-theme.ts`. Declarative packages
express the same configuration as JSON in `or3.theme.json`; the installer
generates the runtime adapter. Start with [Build your first theme](/documentation/themes/first-theme).

```ts
export interface ThemeDefinition {
  name: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;

  colors: ColorPalette;
  borderWidthSubtle?: string;
  borderWidth?: string;
  borderWidthStrong?: string;
  borderRadiusSmall?: string;
  borderRadius?: string;
  borderRadiusLarge?: string;
  borderRadiusPill?: string;
  density?: ThemeDensityTokens;
  focus?: ThemeFocusTokens;
  motion?: ThemeMotionTokens;
  elevation?: ThemeElevationTokens;
  typography?: ThemeTypographyTokens;
  layout?: ThemeLayoutTokens;
  fonts?: ThemeFonts;

  overrides?: Record<string, OverrideProps>;
  cssSelectors?: Record<string, CSSelectorConfig>;
  stylesheets?: string[];

  ui?: Record<string, unknown>;
  propMaps?: PropClassMaps;
  backgrounds?: ThemeBackgrounds;
  chatEmptyState?: ThemeChatEmptyState;
  icons?: Record<string, string>;
  customComponents?: Partial<Record<AppThemeComponent, string>>;
  componentContractVersion?: 1;
  behavior?: './behavior.ts' | `./behavior/${string}.ts`;
  workspaceProfiles?: WorkspaceProfileV1[];
  recommendedWorkspaceProfileId?: string;
}
```

The middle width and radius fields remain the compatibility defaults. Omitted
outer tiers inherit from `borderWidth` or `borderRadius`, respectively.

The compiler emits `--md-border-width-subtle`, `--md-border-width`,
`--md-border-width-strong`, `--md-border-radius-small`, `--md-border-radius`, and
`--md-border-radius-large`. Source controls should consume these tokens with
their existing fallbacks instead of copying the current theme's numeric values.

`borderRadiusPill` emits `--app-radius-pill` (default `9999px`). Use it where
a control is pill-shaped (chips, badges, count pills, pill buttons) by intent:
`border-radius: var(--app-radius-pill, 9999px)`. A square design system sets
it to `0`. True circles such as avatars, status dots, radios and spinners keep
`50%` or `rounded-full`.

Users can still adjust the width and radius tiers in Dashboard → Theme →
Shape & borders; those settings override the theme's values.

- When `customComponents` is non-empty, `componentContractVersion` must match
  the current contract version (`1`). A missing version warns; an incompatible
  version fails validation. See [Replace app components](/documentation/themes/component-overrides).
- `workspaceProfiles` packages declarative workspace layouts with the theme.
  They are registered as choices only; activating a theme never applies one.
  See [Workspace profiles](/documentation/architecture/workspace-profiles).
- `recommendedWorkspaceProfileId` points at one of the packaged profiles as
  an explicit recommendation action, never an automatic selection.
- `behavior` points at trusted client code for interaction feedback CSS cannot
  express. See [Theme behavior](#theme-behavior).

For a practical guide to replacing app components, see
[Replace app components](/documentation/themes/component-overrides).

### AppThemeComponent

Theme component overrides are keyed by a strict union. Paths are relative to the
theme root directory, for example:
`customComponents: { 'chat-message': './components/MyChatMessage.vue' }`.

```ts
export type AppThemeComponent =
  | 'sidebar'
  | 'sidebar-collapsed'
  | 'chat-page'
  | 'chat-message'
  | 'chat-input'
  | 'chat-empty-state'
  | 'document-editor'
  | 'dashboard-modal'
  | 'model-selector'
  | 'system-prompts-modal'
  | 'model-catalog-modal'
  | 'sidebar-auth-button'
  | 'documentation-shell'
  | 'workflow-status';
```

### ColorPalette

Required colors: `primary`, `secondary`, `surface`.

```ts
export interface ColorPalette {
  primary: string;
  secondary: string;
  surface: string;

  onPrimary?: string;
  onSecondary?: string;
  onSurface?: string;

  primaryContainer?: string;
  onPrimaryContainer?: string;
  secondaryContainer?: string;
  onSecondaryContainer?: string;
  tertiary?: string;
  onTertiary?: string;
  tertiaryContainer?: string;
  onTertiaryContainer?: string;
  error?: string;
  onError?: string;
  errorContainer?: string;
  onErrorContainer?: string;
  surfaceVariant?: string;
  onSurfaceVariant?: string;
  inverseSurface?: string;
  inverseOnSurface?: string;
  outline?: string;
  outlineVariant?: string;
  borderColor?: string;
  success?: string;
  warning?: string;
  info?: string;

  // Nuxt UI text roles; derived from onSurface when omitted.
  textMuted?: string;       // --ui-text-muted
  textDimmed?: string;      // --ui-text-dimmed
  textToned?: string;       // --ui-text-toned
  textHighlighted?: string; // --ui-text-highlighted

  dark?: Partial<ColorPalette>;
  [customToken: string]: string | undefined | Partial<ColorPalette>;
}
```

Palette values may be literal colors (hex, `rgb()`, `hsl()`, `oklch()`, …) or
may reference other tokens, so derived roles follow the base roles, including
user edits in Theme Studio and the dark palette:

```ts
colors: {
  primary: '#6750a4',
  onPrimary: '#ffffff',
  // M3 state layer: on-primary at 8% over primary.
  primaryHover: 'color-mix(in srgb, var(--md-on-primary) 8%, var(--md-primary))',
  borderColor: 'var(--md-outline-variant)',
},
```

A reference is `var(--token[, fallback])` or `color-mix(in <space>, a [p%], b
[p%])` whose operands are colors or references. Tokens must not reference each
other in a cycle (`THEME_031`). A dark-mode reference resolves against the dark
values, so a mix authored once in the light palette usually needs no dark
copy.

Role notes:

- `info` is a quiet utility fill, not an informational accent. Nuxt UI's
  `color="info"` uses it for message actions, composer tools, and neutral
  badges and toasts, so most themes set it close to `surface`.
- `textMuted`, `textDimmed`, `textToned`, and `textHighlighted` write Nuxt
  UI's `--ui-text-*` variables directly. Omit them to keep the values derived
  from `onSurface`.

### ThemeFonts

```ts
export interface ThemeFonts {
  sans?: string;
  heading?: string;
  mono?: string;
  baseSize?: string;
  baseWeight?: string;
  dark?: ThemeFontSet;
}
```

### Appearance token groups

All appearance token groups are optional. Consumers must use local literal
fallbacks so themes that omit the contract retain their existing appearance.

```ts
export interface ThemeDensityTokens {
  controlHeightSmall?: string;
  controlHeightMedium?: string;
  controlHeightLarge?: string;
  spaceControl?: string;
  spaceSection?: string;
}

export interface ThemeFocusTokens {
  ringColor?: string;
  ringOffset?: string; // -4px..8px; negative draws the ring inside the control
  insetColor?: string; // inner contrast line for filled controls
  dark?: { ringColor?: string; ringOffset?: string; insetColor?: string };
}

export interface ThemeMotionTokens {
  durationFast?: string;
  durationMedium?: string;
  durationSlow?: string;
  easingStandard?: string;
  easingEntrance?: string;   // elements entering (menus, rows, dialogs)
  easingExit?: string;       // elements leaving
  easingEmphasized?: string; // large, attention-drawing transitions
}

export interface ThemeElevationTokens {
  low?: string;
  medium?: string;
  high?: string;
  dark?: { low?: string; medium?: string; high?: string };
}

// displayLarge … labelSmall: the common 5 × 3 type scale.
export type ThemeTypographyTokens = Partial<Record<ThemeTypeRole, {
  fontFamily?: string;
  fontSize?: string;
  lineHeight?: string;
  fontWeight?: string | number;
  letterSpacing?: string;
}>>;

export interface ThemeLayoutTokens {
  railWidth?: number;     // collapsed sidebar rail, 48–120 CSS px (default 64)
  fabSize?: string;       // primary create button
  fabRadius?: string;
  navItemHeight?: string; // phone navigation bar destinations (default 54px)
}
```

The generated variables are:

| Group | Variables |
|---|---|
| Density | `--app-control-height-small`, `--app-control-height-medium`, `--app-control-height-large`, `--app-space-control`, `--app-space-section` |
| Focus | `--md-focus-ring`, `--app-focus-ring-offset`, `--md-focus-ring-inset` |
| Motion | `--app-motion-duration-fast`, `--app-motion-duration-medium`, `--app-motion-duration-slow`, `--app-motion-easing-standard`, `--app-motion-easing-entrance`, `--app-motion-easing-exit`, `--app-motion-easing-emphasized` |
| Elevation | `--app-elevation-low`, `--app-elevation-medium`, `--app-elevation-high` |
| Typography | `--app-type-<role>-font`, `-size`, `-line-height`, `-weight`, `-tracking` (for example `--app-type-title-medium-size`) |
| Layout | `--app-rail-width`, `--app-fab-size`, `--app-fab-radius`, `--app-nav-item-height` |
| Shape | `--app-radius-pill` |

`focus.dark` and `elevation.dark` are written to the dark-mode block, like
`colors.dark`; other groups apply to both modes. The entrance, exit and
emphasized curves fall back to `easingStandard` where the host uses them (list
rows entering and leaving), and the reduced-motion preference flattens all
four curves to `linear`. The rail width is also read in JavaScript, because the
resizable sidebar measures it and the server writes it into the pre-paint boot
script; read it with `useThemeLayout().railWidth`.

The phone navigation bar's raised create button also reads
`--app-nav-fab-raise` (default `-26px`), `--app-nav-fab-shadow`,
`--app-nav-fab-hover-filter` and `--app-nav-fab-hover-transform`. A design
system that keeps the button inside the bar sets the raise to `0` and the
shadow to `none` in its stylesheet.

Blank, Retro, and Cyberpunk use 100 ms for control feedback and 200 ms for
disclosures and most surfaces. The medium and slow tokens both resolve to
200 ms. Enter and leave use the same `cubic-bezier(0, 0, 0.2, 1)` easing.
Material follows the M3 motion scheme instead: 200/300/500 ms with the
emphasized `cubic-bezier(0.2, 0, 0, 1)` easing.

The globally user-controlled `--app-focus-ring-width` is separate from the
theme DSL and is constrained to 1–4px.

### ThemeBackgroundLayer

Each background slot accepts these fields:

| Field | Behavior |
| --- | --- |
| `image` | URL, `internal-file://<hash>` token, or null |
| `color` | Optional CSS background color |
| `opacity` | Clamped to 0–1 at runtime |
| `repeat` | `repeat`, `no-repeat`, `repeat-x`, or `repeat-y` |
| `size` | CSS background size such as `150px` or `auto 100%` |
| `fit` | `cover` or `contain`; takes precedence over `size` |

The source contract is `app/theme/_shared/types.ts`. See
[Background layers](/documentation/themes/styling#background-layers) for authoring
and [personal background images](/documentation/themes/customize#background-images)
for user uploads.

### ThemeBackgrounds

```ts
export interface ThemeBackgroundSlots {
  content?: {
    base?: ThemeBackgroundLayer;
    overlay?: ThemeBackgroundLayer;
  };
  sidebar?: ThemeBackgroundLayer;
  headerGradient?: ThemeBackgroundLayer;
  bottomNavGradient?: ThemeBackgroundLayer;
}

export interface ThemeBackgrounds extends ThemeBackgroundSlots {
  dark?: ThemeBackgroundSlots;
}
```

### OverrideProps

```ts
export interface OverrideProps {
  variant?: string;
  size?: string;
  color?: string;
  class?: string;
  style?: Record<string, string>;
  ui?: Record<string, unknown>;
  [key: string]: unknown;
}
```

### CSSelectorConfig

```ts
export interface CSSelectorConfig {
  style?: Record<string, string>;
  class?: string;
}
```

## Theme behavior

A source theme can ship a small client script for interaction feedback that
CSS cannot express, such as Material's ripple, which starts where the pointer
lands. Declare it in the definition and default-export
`defineThemeBehavior()`:

```ts
// app/theme/my-theme/theme.ts
export default defineTheme({
  name: 'my-theme',
  // ...
  behavior: './behavior.ts',
});

// app/theme/my-theme/behavior.ts
import { defineThemeBehavior } from '../_shared/theme-behavior';

export default defineThemeBehavior({
  setup({ root, signal, onCleanup, prefersReducedMotion }) {
    root.addEventListener('pointerdown', (event) => {
      if (prefersReducedMotion()) return;
      // ...
    }, { signal, passive: true });
    onCleanup(() => {
      /* undo DOM changes */
    });
  },
});
```

| Context field | Meaning |
|---|---|
| `themeName` | The active theme's name. |
| `root` | `document.documentElement`, which carries `data-theme`. |
| `signal` | Aborted when the theme deactivates; pass it to `addEventListener`. |
| `onCleanup(fn)` | Registers work to undo. Runs at once if the theme is already inactive. |
| `prefersReducedMotion()` | True when the in-app or OS reduced-motion preference is on. |

`setup` runs in the browser after the theme's stylesheets, variables and
classes are applied. It may return a cleanup function or a promise of one.
Every cleanup runs, and `signal` aborts, when the user switches themes, when a
failed setup is abandoned, and when the theme plugin is replaced by HMR.

Behavior is trusted host code, like `customComponents`. The host loads it only
from source theme directories (`app/theme/<name>/behavior.ts` or
`app/theme/<name>/behavior/<file>.ts`). A theme from any other source cannot
supply behavior: its `behavior` field is ignored (fail closed), with a
development warning. Validation rejects any other path (`THEME_032`).

## defineTheme()

Factory for type-safe theme definitions with runtime validation (dev-only).

```ts
import { defineTheme } from '~/theme/_shared/define-theme';

export default defineTheme({
  name: 'blank',
  colors: {
    primary: '#086db8',
    secondary: '#ff6b6b',
    surface: '#ffffff',
  },
});
```

## v-theme Directive

Registered in `app/plugins/00.theme-directive.ts` (SSR no-op) and
`app/plugins/91.auto-theme.client.ts` (client implementation).

### Usage

```vue
<UButton v-theme>Click</UButton>
<UButton v-theme="'chat.send'">Send</UButton>
<UButton v-theme="{ identifier: 'chat.send', theme: 'blank', context: 'chat' }">
  Send
</UButton>
```

### Binding values

- No value: auto-detect component name + context.
- String: treated as `identifier` (no parsing into context).
- Object: `{ identifier?, theme?, context? }`.

### Context detection

The directive walks DOM ancestry and matches these containers:

- `#app-chat-container` or `[data-context="chat"]`
- `#app-sidebar` or `[data-context="sidebar"]`
- `#app-dashboard-modal` or `[data-context="dashboard"]`
- `#app-header` or `[data-context="header"]`
- fallback: `global`

For manual bindings (`v-theme="{ context: '...' }"`), the known context set is:

- `chat`
- `sidebar`
- `dashboard`
- `header`
- `global`
- `settings`
- `shell`
- `message`
- `modal`
- `document`
- `image-viewer`
- `images`
- `prompt`
- `docs`
- `ui`

These values come from the shared context list used by the theme runtime (`app/theme/_shared/contexts.ts`).

### Attributes added

The directive sets `data-v-theme` and may add `data-id`,
`data-theme-color`, `data-theme-variant`, and `data-theme-size`
on the rendered element. It also applies resolved `class` and `style` values
and removes only the DOM state it owns when the theme changes or the directive
unmounts.

The directive does **not** mutate Vue component props. For component props,
bind the reactive result from `useThemeOverrides()`:

```vue
<script setup lang="ts">
const sendTheme = useThemeOverrides({
  component: 'button',
  context: 'chat',
  identifier: 'chat.send',
  isNuxtUI: true,
});
</script>

<template><UButton v-bind="sendTheme">Send</UButton></template>
```

## RuntimeResolver

`app/theme/_shared/runtime-resolver.ts`

```ts
export interface ResolveParams {
  component: string;
  context?: string;
  identifier?: string;
  state?: string;
  element?: HTMLElement;
  isNuxtUI?: boolean;
}

export interface ResolvedOverride {
  props: Record<string, unknown>;
}

class RuntimeResolver {
  constructor(compiledTheme: CompiledTheme);
  resolve(params: ResolveParams): ResolvedOverride;
}
```

Notes:
- `element` enables attribute selector matching.
- `state` is only used if you pass it in manually.
- Non-Nuxt UI components map `variant`/`size`/`color` to classes via `propMaps`.

## Composables

### useThemeResolver

`app/composables/useThemeResolver.ts`

```ts
const { resolveOverrides, activeTheme, setActiveTheme } = useThemeResolver();
```

### useThemeOverrides (reactive)

```ts
const overrides = useThemeOverrides({
  component: 'button',
  context: 'chat',
  identifier: 'chat.send',
  isNuxtUI: true,
});
```

### useIcon

Resolves a semantic icon token to a concrete icon name for the active theme:

```ts
import { useIcon } from '~/composables/useIcon';
const icon = useIcon('chat.send'); // computed<string>
```

Create the computed during component setup. Read `icon.value` in script and
bind `icon` in a Vue template, where top-level refs are unwrapped. Tokens are
typed by `IconToken` in `app/config/icon-tokens.ts`; add a host token there before
using it in source controls. Theme maps use `IconMap` from
`app/theme/_shared/icon-registry.ts` and fall back to `DEFAULT_ICONS` for omitted
tokens. Let the theme loader register maps; theme authors do not need a second
registration plugin. See [icon authoring](/documentation/themes/styling#icons).

The token may also be a ref or getter, such as `useIcon(() => props.iconToken)`,
when the requested semantic token can change after setup.

### useUserThemeOverrides

`app/core/theme/useUserThemeOverrides.ts` manages browser-local personal
appearance. Create it during client component setup or client Nuxt plugin
initialization: its first browser call resolves the Nuxt theme plugin. It is a
shared browser store, not request-scoped SSR state or a portable SDK API.

| Member | Behavior |
| --- | --- |
| `overrides` | Computed overrides for the active light/dark mode |
| `light`, `dark`, `activeMode` | Shared refs; use the methods below to change preferences |
| `set(patch)` | Validates and deep-merges a partial `UserThemeOverrides` into the active mode |
| `reset(mode?)`, `resetAll()` | Discards the chosen mode's customizations or both modes |
| `switchMode(mode)` | Changes the active mode and asks the theme plugin to apply it |
| `reapply()` | Schedules merged appearance application and persistence |

`UserThemeOverrides` is defined in `app/core/theme/user-overrides-types.ts`.
Colors, backgrounds, shape, density, and elevation have `enabled` switches;
setting their values alone does not enable those groups. Typography values apply
directly. For example, inside a client component's setup:

```ts
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';

const personalTheme = useUserThemeOverrides();
function increaseFont() {
  const current = personalTheme.overrides.value.typography?.baseFontPx ?? 20;
  personalTheme.set({
    typography: { baseFontPx: Math.min(current + 1, 24) },
  });
}
```

Appearance application is batched and localStorage persistence is delayed by
50ms. A successful `set()` call does not confirm durable storage; quota failures
can still prevent saving. Light/dark override keys are listed in
[persistence](/documentation/themes/architecture#persistence). Global focus
width and motion preferences have a separate accessibility owner. The store's
HMR teardown stops its watcher/observer and revokes owned background URLs.

`ui.reducePatternsInHighContrast` caps explicitly configured workspace
base/overlay and sidebar opacities at 0.04 while a high-contrast mode is active.
Saved background preferences use `internal-file://<hash>` tokens; the runtime
owns their temporary object URLs. See
[background images](/documentation/themes/customize#background-images).

### useThemeSelection

Reads and writes the active workspace's theme selection. The source of truth is
its Dexie KV store (`theme_selection`); cross-device propagation depends on
the configured workspace sync provider. A legacy
`localStorage.activeTheme` value is migrated once. The `or3_active_theme`
cookie supplies the first SSR paint.

```ts
const { selectedTheme, setSelectedTheme, ensureLoaded, isLoaded } = useThemeSelection();
await ensureLoaded();
if (isLoaded()) console.log(selectedTheme.value);
await setSelectedTheme('cyberpunk');
```

`setSelectedTheme()` persists the preference; activate the appearance through
`useThemeResolver().setActiveTheme()` or `$theme.setActiveTheme()`.

`selectedTheme` is a read-only ref. Await `ensureLoaded()` before reading it.
`isLoaded()` reports whether the current workspace loaded successfully. A
failed read leaves it false so you can retry.

### Typed override helpers

`app/composables/useTypedThemeOverrides.ts` provides type-safe wrappers around
`useThemeOverrides()` for common Nuxt UI components. Each merges base props
with theme overrides and returns a computed:

- `useButtonOverrides(params, baseProps)`
- `useInputOverrides(params, baseProps)`
- `useTextareaOverrides(params, baseProps)`
- `useModalOverrides(params, baseProps)`
- `usePlainOverrides(params, baseProps)` (plain HTML elements)

## Theme plugin ($theme)

Injected by `app/plugins/90.theme.client.ts` and
`app/plugins/90.theme.server.ts`.

Key APIs:

- `set(name)` / `toggle()` / `get()` / `system()` for light/dark mode classes
- `activeTheme` ref
- `setActiveTheme(themeName, isValid?, persist = true)` returns a `Promise<ThemeSwitchResult>` on the client. Pass `undefined, false` after the name to preview without saving. An optional `isValid` callback can cancel a stale request.
- `prewarmTheme(themeName)` prepares client assets without activating or saving the theme.
- `getResolver(themeName)`
- `getTheme(themeName)`
- `loadTheme(themeName)`
- `resolversVersion` ref
- `activeComponents` ref

The client switch result has this shape.

```ts
interface ThemeSwitchResult {
    ok: boolean;
    status: 'applied' | 'noop' | 'superseded' | 'failed';
    activeTheme: string;
    reason?: string;
    error?: unknown;
}
```

`applied` and `noop` are successful. Ignore `superseded` when a newer request
takes over. On `failed`, the current theme stays active.

### activeComponents

`activeComponents` is the runtime map of resolved app component targets.

It always contains every supported `AppThemeComponent` key. Any key not
overridden by the active theme points to the core default component.

SSR resolves components for the cookie/default theme. The client applies that
server-rendered theme before hydration. If the persisted client selection differs,
it switches after `onNuxtReady`, preserving the server-rendered structure during
hydration. See [Runtime and architecture](/documentation/themes/architecture).

## CLI Commands

- `bun run theme:create` scaffold a theme in `app/theme/<name>` (writes
  `theme.ts` and a `README.md`).
- `bun run theme:validate [name]` validate themes and regenerate
  `types/theme-generated.d.ts` and the metadata manifest
  (`app/theme/_shared/theme-manifest.generated.ts`). The compiler processes all
  themes before filtering the requested report. This is configuration validation,
  not a full TypeScript or component conformance check.
- `bun run theme:build-css` build `/public/themes/<name>.css` from
  `cssSelectors.style`.
- `bun run theme:switch` update `OR3_DEFAULT_THEME` in `.env`
  (restart the host to pick up the new deployment default; this does not change
  the current browser selection).

During development, the theme compiler also runs as a Vite plugin
(`plugins/vite-theme-compiler.ts`). It validates themes on build start and
recompiles types and CSS on theme file changes (HMR).

## Generated Types

`types/theme-generated.d.ts` provides:

- `ThemeName` (available theme names)
- `ThemeContext` (known context names)
- `ThemeIdentifier` (available identifiers from overrides)
- `ThemeDirective` / `ThemeDirectiveValue` (directive binding types)


## Empty chat panes

`chatEmptyState` is optional. Omission or `false` disables the surface. Only Blank opts in by default. It appears in an unbound chat pane with no messages or active operation, directly above the existing composer. Saved conversations loading history do not show it. The first-run welcome modal retains priority.

```ts
chatEmptyState: {
  heading: 'Welcome',
  description: 'Choose where to begin.',
  hero: { src: '/welcome.webp', width: 1536, height: 1024 },
  accent: false,
  background: { image: '/clouds.webp', fit: 'cover', repeat: 'no-repeat' },
  actions: [
    { id: 'start-chat', label: 'Start a chat', icon: 'sidebar.category.chats' },
    { id: 'start-project', label: 'Start a project' },
    { id: 'create-document', label: 'Create a document' },
  ],
  layout: 'cards', // 'cards' | 'compact' | 'stacked'
  dark: {
    hero: { src: '/welcome-dark.webp', width: 1536, height: 1024 },
    background: { image: '/clouds-dark.webp', fit: 'cover' },
  },
},
```

Without `actions`, the first three shortcuts above appear. Actions may also use these IDs, which run the command palette command of the same name when it is available: `new-system-prompt`, `open-system-prompts`, `open-dashboard`, `open-image-library`, `open-theme-settings`, `open-ai-settings`, `toggle-theme`.

- An enabled empty object uses neutral action labels/descriptions and semantic icons, with no default artwork or heading. Blank's artwork lives in its definition; its heading and introduction are disabled.
- Hide `heading`, `description`, `hero`, `accent`, or `background` individually with `false`. Image objects accept `src`, positive intrinsic `width`/`height`, and optional `alt` (omitted/empty means decorative).
- Assets accept public paths beginning with `/`, HTTP(S) URLs, and existing `internal-file://` tokens. Keep editable source files outside the application bundle. Preserve exported alpha, including partial background alpha.
- Backgrounds accept the existing `image`, `color`, `opacity` (0–1), `fit`, `size`, and `repeat` fields. They apply only inside the eligible pane. Failed images disappear without disabling actions or the composer.
- Omitted `actions` means the three standard actions. An array defines visible IDs and their order; omitted IDs are hidden and `[]` hides all actions. Each entry can override `label`, `description` (or `false`), and a semantic `icon` token. Unknown or duplicate IDs fail validation.
- Dark fields override base fields by top-level property. Image/background objects and action arrays replace whole values. Omitted dark fields inherit base values; explicit `false` or `[]` remains disabled. `dark: false` disables the entire surface in dark mode. Set dark image fields explicitly to avoid inheriting light artwork.
- Card layouts respond to each pane’s dimensions, including desktop splits: wide panes show three cards, narrower panes use readable rows, and short panes collapse decoration to keep actions and the composer visible. Cards grow with their text instead of inheriting fixed button heights.
- Start a chat focuses the existing composer, preserving its draft and attachments. Start a project opens its naming form. Create a document immediately creates an Untitled document and focuses its title for inline editing. Documents open in a new tab, preserving the blank chat tab. Legacy layouts without workspace tabs defer document opening so the draft stays visible. Projects open the existing project workspace in the sidebar.
- Signed-out visitors see the configured actions; account-required actions open the provider's sign-in dialog directly when clicked. Deployment settings still hide disabled features, and signed-in read-only users cannot create projects or documents. Theme configuration cannot grant capabilities. Stale pane/workspace requests cannot redirect another pane. A saved item with failed navigation offers Open without creating it again.

Use `bun run theme:validate <theme>` and `bun run theme:build-css` after authoring changes. Declarative installation validates the same schema. Custom layout/spacing belongs in the styling hooks below or a trusted `chat-empty-state` replacement.
