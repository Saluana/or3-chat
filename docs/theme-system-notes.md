# Theme system friction: findings from the Material and Carbon themes

Two themes were forked from Blank at the same time: **Material** (Google
Material Design 3, `app/theme/material`) and **Carbon** (IBM Carbon). Both
authors recorded what got in the way. This file merges the two reports and
removes duplicates. Each item gives the problem, where it lives, which fork hit
it, and a suggested fix. Items are ordered roughly by impact.

## Status

All items except the Blank stylesheet split are now addressed. Defaults match
the previous behaviour, so Blank, Retro and Cyberpunk render the same unless
noted. Material and Carbon both author their type scale, motion curves, focus,
layout and palette through the new tokens; Carbon's `--cds-*` tokens alias the
host roles where they match, so Dashboard → Theme colour overrides reach its
components.

| # | Item | Status |
|---|---|---|
| 1 | Forking copies ~6,000 lines | **Deferred** (Blank stylesheet split skipped for now). Items 2–4 and 13 remove the parts that forced copying: name checks, hard-coded visuals, copied tests. |
| 2 | Core special-cases Blank by name | **Done.** `--app-chat-list-mask`, `--app-welcome-provider-surface` and `--app-welcome-separator-width` hooks (Blank sets them in its stylesheet); the publish-ready rules moved into Blank's stylesheet; the wizard and template pages use `NEUTRAL_THEME` from `_shared/neutral-theme.ts`. |
| 3 | Hard-coded core visuals | **Done.** New identifiers `button#sidebar.search-shortcut`, `button#sidebar.chats-home`, `button#sidebar.chats-new-chat`; `--sb-welcome-secondary-*` and `--sb-welcome-radius`; the phone nav FAB reads `--app-fab-*` and `--app-nav-fab-*`; plain-element override classes are merged with tailwind-merge (`mergeOverrideClasses`). |
| 3a | Side effect of tailwind-merge | Merging changed which class wins where stylesheet order used to decide. The phone-nav overrides in Blank, Retro and Cyberpunk were trimmed so every control computes the same styles as before (checked at rest, hover, active and hover+active in light and dark). |
| 4 | `!important` and cascade layers | **Documented** in `themes/styling.md` ("Cascade layers and `!important`"), with the shared-recipe pitfall. |
| 5 | Coarse token vocabulary | **Done.** `motion.easingEntrance/Exit/Emphasized`, a 15-role `typography` scale (`--app-type-*`). Material now authors its type scale and curves once in `theme.ts`. |
| 6 | Literal-only colours | **Done.** Palette entries may be `var()` or `color-mix()` over tokens (cycles rejected, `THEME_031`); Theme Studio resolves them for its swatches. `textMuted/Dimmed/Toned/Highlighted` write `--ui-text-*`. `info` is documented as a quiet utility fill. Material's state layers now reference their role tokens. |
| 7 | Hard-coded radii | **Done.** `borderRadiusPill` → `--app-radius-pill`, used by core pill surfaces and Blank's pills. True circles keep `50%`. (Radius and border-width *tiers* were already user-adjustable in Dashboard → Theme → Shape & borders.) |
| 8 | Focus tokens | **Done.** `focus.insetColor` → `--md-focus-ring-inset`; `ringOffset` accepts -4px…8px. |
| 9 | Mode-specific focus/elevation | **Done.** `focus.dark` and `elevation.dark`. |
| 10 | Icon bundling edits `nuxt.config.ts` | **Done.** `icon-collection.ts` and `icons.config.ts` are discovered by `shared/config/theme-icon-sources.ts`. |
| 11 | No behaviour code | **Done.** `behavior: './behavior.ts'` with `defineThemeBehavior({ setup(ctx) })`, owner-scoped cleanup, source themes only (fail closed). Material uses it for a pointer-origin ripple. |
| 12 | Navigation geometry | **Done.** `layout.railWidth` (read by the shell via `useThemeLayout()`), `fabSize`, `fabRadius`, `navItemHeight`. |
| 13 | Hard-coded theme lists and tests | **Done.** Fallback lists use `GENERATED_THEME_METADATA`; `theme-conformance.test.ts` runs for every manifest theme (it found and fixed a missing 16px mobile input size in Cyberpunk, which moves content below the phone search field down by 1px). |
| 14 | Quiet failures in development | **Done.** Unregistered stored themes warn in the server and browser consoles; validation errors show in the Vite overlay instead of exiting; new `theme.ts` folders trigger a rebuild. |
| 15 | Double table bottom edge | **Done** in `or3-prose.css` for every theme; Material's local fix was removed. |
| 16 | Documentation drift | **Done.** README example rewritten; layer rule, hooks, icon discovery, new tokens and behavior documented. |

---

## 1. Forking means copying about 6,000 lines of undocumented contract

*Hit by: Material, Carbon*

- **No inheritance.** There is no `extends: 'blank'`. A fork copies the whole
  directory, and Blank's `styles.css` alone is about 3,000 lines. Later fixes to
  Blank's layout rules (mobile sizing, overlay fixes, sidebar geometry) never
  reach the forks.
- **Mechanical renaming.** Every `--blank-*` variable (about 400 references),
  every `blank2-chat-*` class and every `html[data-theme="blank"]` selector has
  to be renamed by hand.
- **No stable theming surface.** The stylesheet restyles core app classes with
  `!important` and escalating specificity, for example `.cm-user`,
  `.unified-sb-item`, `.page-link-btn`, `#top-header[data-sidebar-state]` and
  `.workspace-chrome`. None of these classes is a documented, versioned
  contract, so a fork inherits a large surface that can break silently when the
  markup changes. It is also hard to tell what a new theme must cover.
- **Accessibility rules copied per theme.** Blank's mobile block is about 500
  lines: 40px touch floors, and 16px inputs so iOS does not zoom. That is
  accessibility behaviour, not visual identity, yet every theme has to copy it.

*Suggestions:*
- Split Blank's stylesheet into a theme-agnostic layout and accessibility layer
  owned by the host (or a shared, opt-in `_shared/base-modern.css`), plus a thin
  visual layer per theme.
- Alternatively, support `extends` with per-theme token overrides.
- Scope theme stylesheets automatically, for example by wrapping them in the
  active theme's selector at build time, so authors write plain selectors.
- Publish a list of stable theming hooks: per-surface custom properties like
  the `--or3-tab-*` set the tab bar already exposes, or `data-theme-target`
  attributes.

## 2. Core components special-case the Blank theme by name

*Hit by: Material, Carbon*

Forks silently lose behaviour that the host gives only to `blank`:

- `app/components/chat/ChatContainer.vue` (around line 2027) has
  `html:not([data-theme='blank']) .chat-message-list { mask-image: … }`. Every
  theme except Blank gets the mobile message fade mask, including forks that
  draw their own composer fade.
- `app/components/chat/ChatWelcomeCard.vue` (around line 352) applies the
  welcome-card provider surface and separator width only for
  `data-theme="blank"`.
- `app/components/dashboard/templates/WorkspaceTemplateEditor.vue` (around line
  1530) styles `.template-publish-ready` only for Blank and reads
  `--blank-brand-accent`.
- `TemplateLanding.vue`, `TemplateAccentPicker.vue` and `app/wizard/main.ts`
  import `~/theme/blank/theme` directly.

*Suggestion:* replace the name checks with a capability or token the theme
declares, such as `features: { composerFade: true }` or a CSS custom property
like `--app-chat-list-mask: none`.

## 3. Core components hard-code visual decisions a theme has to undo

*Hit by: Material, Carbon*

- **Inline `!important` utilities.** `SidebarHomePage.vue`'s welcome buttons
  use `bg-[color-mix(in_srgb,var(--sb-welcome-accent)_6%,var(--md-surface))]!`
  and `rounded-[var(--md-border-radius,12px)]` inline.
- **Scoped component CSS.** `SideMobileBottomNav.vue` builds a raised, circular
  Create FAB into its scoped styles: `margin-top: -26px`, a primary glow and a
  hover lift. Its destinations get a 54px, small-radius, `primary/10` active
  look from hard-coded class strings. M3 does not allow a FAB inside a
  navigation bar, so Material has to cancel each property through
  `cssSelectors` and stylesheet rules.
- **No tailwind-merge for override classes.** The bottom bar concatenates
  override classes without tailwind-merge, unlike Nuxt UI recipes, so a theme
  must `!`-suffix every utility it changes.
- **Sub-controls without an override identifier:**
  - The search field's `Ctrl+K` hint in `SidebarSearchField.vue` is a raw
    `<button>` with fixed classes. A theme can only move it by padding the
    input's `trailing` slot.
  - The Home and New chat buttons in `SidebarChatsPage.vue` have an inline
    `primary/5` tint and no identifier.

*Suggestion:* move core colour, radius and geometry decisions into variables or
theme targets. Give every themeable control an override identifier, and merge
override classes with tailwind-merge everywhere.

## 4. `!important` and cascade layers are an undocumented trap

*Hit by: Material, Carbon*

- **Layered beats unlayered.** Tailwind 4 puts arbitrary utilities in
  `@layer utilities`. For `!important` declarations, a layered rule beats an
  unlayered one. So a theme stylesheet's `!important` override silently loses
  against a core `…!` utility, and the theme has to wrap its overrides in
  `@layer utilities { … }` to win.
- **Found by accident.** Blank discovered this for `UCard`'s `ring-0!`, and
  both forks rediscovered it. The theme docs do not mention it.
- **Leaks through shared configs.** In `overrides`, a generic recipe with
  `w-full!` (meant for the rail buttons) leaked into the sidebar toggle because
  both used a shared config object, and no stylesheet rule could undo it.

*Suggestion:* document the layer rule in `themes/styling.md`, and reduce the
need for it by following item 3.

## 5. The token vocabulary is too coarse for real design systems

*Hit by: Material, Carbon*

| Area | What the host models | What M3 needs | What Carbon needs |
|---|---|---|---|
| Motion | `durationFast`/`Medium`/`Slow` and one `easingStandard` | 16 durations and 6 easings | 6 durations (`fast-01` 70 ms … `slow-02` 700 ms) and 6 curves (standard, entrance and exit, each productive and expressive) |
| Shape | 3 radius tiers | 9 corner tokens | (see item 7) |
| Elevation | 3 levels | 6 levels | (see item 9) |
| Typography | none | 15 type roles | — |

- **No entrance or exit easing.** Modal and menu enter/leave curves can only be
  set by overriding Nuxt UI's animation classes in a stylesheet. Material
  matches `animate-[scale-in_200ms…]` class names to do this.
- **Duplicate token sets.** Every rich design system ends up re-declaring its
  real tokens in CSS next to the official ones. Material ships a full
  `--md-sys-*` block in its stylesheet.

*Suggestions:*
- Add `easingEntrance` and `easingExit` (and optionally an expressive pair) to
  `ThemeMotionTokens`, and use them in the shared overlay animations.
- Add a typography token group.
- Allow longer ladders for shape, elevation and duration, or let a theme
  declare named extra tokens.

## 6. Colour tokens are literal-only and shaped like Material

*Hit by: Material, Carbon*

- **Literal colours only.** `validate-theme.ts` rejects `color-mix()` and
  `var()` in palette entries. So M3 state layers (`surfaceHover`,
  `primaryHover`, `errorActive`, …) had to be pre-blended to hex by hand. They
  go stale as soon as a user customises `surface` or `primary` in Theme Studio.
- **Lossy role mapping for layered systems.** Carbon is defined by layers
  (`$background`, `$layer-01..03`, `$field-01..03`, and hover/active/selected
  for each layer) and by text roles (`primary`, `secondary`, `placeholder`,
  `helper`, `on-color`, `disabled`). The host exposes Material roles plus a few
  extras, so the mapping loses information.
- **`info` is not informational.** The host uses `info` as a neutral quiet
  surface, not an informational colour, and this is not documented.
- **Derived text colours.** `--ui-text-muted` and `--ui-text-dimmed` are
  derived with `color-mix` from `on-surface` rather than authored. Carbon had
  to override the Nuxt UI variables in its stylesheet to get exact text colours.

*Suggestions:*
- Allow `color-mix()` that references other tokens, or derive hover/active
  tokens automatically from state-layer opacities.
- Let themes author `--ui-text-muted`, `--ui-text-dimmed`, `--ui-text-toned`
  and `--ui-bg-*` directly.
- Document what each extra role (`info`, …) is used for.

## 7. Radius tokens are tiers, but components hard-code radii

*Hit by: Carbon*

Setting all three radius tokens to `0px` did not make the UI square. Blank's
stylesheet and several shared components use literal `999px`, `rounded-full`,
28px composer radii, `calc(var(--md-border-radius-large) + 12px)`, and so on. A
theme that wants a different shape language has to hunt all of these down.

*Suggestion:* add a `borderRadiusPill` token (or `--app-radius-pill`) and use it
wherever `999px` or `rounded-full` means "pill". Square systems can then set it
to 0 while true circles (avatars, radios, spinners) stay at `50%`.

## 8. Focus tokens cannot express real focus styles

*Hit by: Carbon*

- **No inner focus colour.** `focus` has only `ringColor` and `ringOffset`.
  Carbon's focus on filled controls is a 2px `$focus` border plus a 1px
  `$focus-inset` (white) inner line, so the ring stays visible on blue buttons.
  The inner colour had to be written by hand into every button compound
  variant.
- **No negative offsets.** Carbon draws focus inside the control
  (`outline-offset: -2px`). The validator rejects `-2px`
  (`THEME_025: must be a safe CSS length`), so the inset focus had to be
  re-implemented in each recipe with `-outline-offset-2`. (How that failure is
  reported is covered in item 14.)

*Suggestions:*
- Add an optional `focus.insetColor`, rendered as `--md-focus-ring-inset`, and
  use it in the shared focus utility.
- Accept bounded negative lengths for `ringOffset`, for example -4px to 8px.

## 9. Focus, motion and elevation tokens cannot differ by mode

*Hit by: Carbon*

Carbon's `$focus` is Blue 60 in the White theme but white in Gray 100. The
`focus`, `motion` and `elevation` groups have no dark variant. So Carbon points
`ringColor` at its own `--cds-focus` variable in the stylesheet, which Theme
Studio's token preview cannot resolve before the stylesheet loads. Material hit
the same limit with elevation and redefines `tw-shadow` per mode in its
stylesheet.

*Suggestion:* allow `focus` and `elevation` to take `{ light, dark }`, the way
`colors` does.

## 10. Theme icon bundling requires editing `nuxt.config.ts`

*Hit by: Material, Carbon*

- **Three edits in the root config.** Theme icon maps are resolved at runtime.
  For static and offline builds, each theme's icons must be wired into
  `nuxt.config.ts` by hand: the import, `customCollections`, and the
  `icon.clientBundle.icons` spread and prefix filter. Both Blank's Solar subset
  and Material's `m3-symbols` subset need this.
- **Breaks offline only.** A theme that forgets this works in dev, through the
  icon API, and breaks offline.
- **Not self-contained.** A theme directory can never stand on its own.

*Suggestion:* the theme compiler already globs `app/theme/*`. Have it also
discover `app/theme/*/icon-collection.ts` and emit the union of icon names, and
have `nuxt.config.ts` read that output.

## 11. Themes cannot run behaviour code

*Hit by: Material*

M3 requires ripples that start where the pointer lands. Themes can contribute
only CSS, overrides and component replacements, so Material approximates the
ripple in CSS, growing from the centre with `@property`.

*Suggestion:* add a small `setup(ctx)` or `onActivate()` hook with an
owner-scoped cleanup handle. That would allow faithful interaction feedback
without a parallel plugin.

## 12. Navigation geometry is not themeable

*Hit by: Material*

- **Fixed rail width.** `PageShell.vue` passes `:collapsed-width="64"` and
  `SidebarHeader.vue` writes `width: 64px` inline, so a theme cannot adopt M3's
  80dp navigation rail. Material fits the 56×32 active indicator into a 64px
  rail and uses the 40px small FAB instead of the 56px standard FAB.
- **No shared FAB or nav bar tokens.** The rail's create button
  (`button#sidebar.new-chat`) and the phone bar's create button
  (`.mobile-nav-create-fab`) are styled through unrelated selectors. Keeping
  "one FAB" consistent across layouts relies on duplicated values.

*Suggestion:* expose the rail width, and the nav bar and FAB sizes, as theme
tokens that the layout reads.

## 13. Theme lists and tests are hard-coded

*Hit by: Material, Carbon*

- **Fallback lists.** `DashboardThemeSelector.vue` and `pages/admin/themes.vue`
  fall back to a literal `[retro, blank]` list when the theme plugin is not
  ready, so every other theme disappears in that state.
- **Enumerated suites.** `theme-app-config.test.ts`,
  `activation-transaction.test.ts` and the e2e token matrix list
  `blank/retro/cyberpunk` literally. A new built-in theme is not covered unless
  each list is edited (Material added itself to `theme-app-config.test.ts`).
- **Copied tests.** `blank/__tests__/design-scale.test.ts` and
  `mobile-control-sizing.test.ts` hard-code `app/theme/blank` and Blank's token
  names. A fork copies them verbatim, and they then test the fork against
  Blank's design rules.

*Suggestions:*
- Use `GENERATED_THEME_METADATA` as the fallback list.
- Add a shared, parameterised conformance suite that iterates the manifest
  (minimum font size, mobile touch targets, contrast), with each theme
  supplying its own expected scale.

## 14. New themes fail quietly during development

*Hit by: Carbon*

- **Discovery needs a restart.** `import.meta.glob` discovery runs at startup.
  A new theme folder is not picked up until the dev server restarts, and in the
  meantime the app silently falls back to the previous theme. There is no
  warning that the requested theme is unknown, even though the cookie and
  `localStorage` asked for it.
- **Validation errors are hidden.** A validation failure (such as the negative
  `ringOffset` in item 8) makes the dev launcher exit with code 1, and the
  error appears only in the launcher log.

*Suggestions:*
- Log a dev warning when the requested theme is not in the manifest, and
  mention the restart in the `theme:create` output and the docs.
- Show validation failures as a dev overlay warning rather than a hard exit.

## 15. Shared prose tables draw a double bottom edge

*Hit by: Material*

`app/assets/css/or3-prose.css` gives the table wrapper a border and also lets
the last row's cells keep their bottom rule. The bottom edge therefore renders
at 2px while the rounded corners stay at 1px, so the corners look faded.
Material corrects this in its own stylesheet. The shared rule is unchanged, so
Blank, Retro and Cyberpunk still show it.

*Suggestion:* fix it in core by removing the last row's bottom border inside
the wrapper.

## 16. Documentation drift

*Hit by: Carbon*

`app/theme/README.md`'s "minimal example" is named `blank`, sets
`isDefault: true`, and uses IBM Plex Sans with blue colours. That matches
neither Blank (system UI font, near-black primary, not the default) nor any
shipped theme. The theme docs also omit the cascade-layer rule from item 4.
