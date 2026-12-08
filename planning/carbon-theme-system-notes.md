# Theme system friction found while building the Carbon theme

Notes collected while forking `blank` into `carbon`. Each item says what got in
the way, where it lives, and a suggested fix. Ordered roughly by impact.

## 1. No theme inheritance: "forking" means copying ~6,000 lines

There is no `extends: 'blank'`. Forking required copying the whole directory
(`styles.css` alone is ~3,000 lines of blank-specific polish) and then
mechanically renaming every `--blank-*` variable, `blank2-chat-*` class and
`html[data-theme="blank"]` selector. Any later fix to blank's layout rules
(mobile sizing, overlay fixes, sidebar geometry) will not reach the fork.

*Suggestion:* split blank's stylesheet into a theme-agnostic "layout fixes"
layer the host owns (or a shared, opt-in `_shared/base-modern.css`) and a thin
visual layer per theme; or support `extends` with per-theme token overrides.

## 2. Core components hard-code the blank theme by name

Forks silently lose behavior that the host only gives to `blank`:

- `app/components/chat/ChatContainer.vue` (~line 2027):
  `html:not([data-theme='blank']) .chat-message-list { mask-image: … }`, so
  every theme except blank gets the mobile message fade mask, including forks
  of blank that draw their own composer fade.
- `app/components/chat/ChatWelcomeCard.vue` (~line 352): welcome-card provider
  surface and separator width only for `data-theme="blank"`.
- `app/components/dashboard/templates/WorkspaceTemplateEditor.vue` (~line 1530):
  publish button styling only for blank.
- `TemplateLanding.vue`, `TemplateAccentPicker.vue` and `app/wizard/main.ts`
  import `~/theme/blank/theme` directly.

*Suggestion:* replace name checks with a capability/token the theme declares
(e.g. `chatComposer: { drawsFade: true }` or a CSS custom property such as
`--app-chat-list-mask: none`).

## 3. Per-theme icon bundling requires editing `nuxt.config.ts`

Theme icon maps are resolved at runtime, so for static/offline builds each
theme's `icons.config.ts` must be imported into `nuxt.config.ts` by hand and
spread into `icon.clientBundle.icons`. A new theme that forgets this works in
dev (icon API) and breaks offline. Blank's custom Solar collection also needs a
hand-written prefix filter there.

*Suggestion:* have the theme compiler (which already globs `app/theme/*`) emit
the union of icon names, and read that in `nuxt.config.ts`.

## 4. New theme folders are not discovered until the dev server restarts

`import.meta.glob` discovery runs at startup; the new theme silently falls back
to the previous one (no warning that `carbon` is unknown even though the cookie
and `localStorage` asked for it).

*Suggestion:* log a dev warning when the requested theme isn't in the manifest,
and mention the restart in `theme:create` output / docs.

## 5. Motion tokens are too coarse for Carbon (and most real systems)

`motion` exposes `durationFast/Medium/Slow` and a single `easingStandard`.
Carbon specifies six durations (`fast-01` 70ms … `slow-02` 700ms) and six
curves (standard/entrance/exit × productive/expressive). Entrance and exit
easing in particular have no host token, so modal/menu enter and leave curves
can only be set by stylesheet overrides of Nuxt UI's animation classes.

*Suggestion:* add `easingEntrance`, `easingExit` (and optionally an
`expressive` pair) to `ThemeMotionTokens`, and use them in the shared overlay
animations.

## 6. Focus tokens can't express Carbon's two-tone inset focus

`focus` has `ringColor` and `ringOffset` only. Carbon's focus on filled
controls is a 2px `$focus` border *plus* a 1px `$focus-inset` (white) inner
line so the ring stays visible on blue buttons. There is no token for the inner
color, so it had to be hand-written into every button compound variant.

*Suggestion:* add an optional `focus.insetColor` (rendered as
`--md-focus-ring-inset`) and use it in the shared focus utility.

## 7. `focus.ringColor`, `elevation` etc. are mode-independent

Carbon's `$focus` is Blue 60 in White but **white** in Gray 100. The focus,
motion and elevation token groups have no `dark` variant, so the theme points
`ringColor` at its own `--cds-focus` variable defined in the stylesheet. That
works, but the token preview in Theme Studio can't resolve it before the
stylesheet loads.

*Suggestion:* allow `focus`/`elevation` to take `{ light, dark }` like `colors`.

## 8. Color roles don't line up with a layered (non-Material) system

Carbon is defined by layers (`$background`, `$layer-01..03`, `$field-01..03`,
hover/active/selected per layer) and by text roles (`primary`, `secondary`,
`placeholder`, `helper`, `on-color`, `disabled`). The host exposes Material
roles plus a few extras (`surfaceHover`, `info`, ...). Mapping is lossy:
e.g. `info` is used by the host as a *neutral quiet surface*, not as an
informational color, and `--ui-text-muted`/`--ui-text-dimmed` are derived by
`color-mix` from `on-surface` rather than authored. I had to override the
Nuxt UI variables in the stylesheet to get exact Carbon text colors.

*Suggestion:* let themes author `--ui-text-muted/dimmed/toned` and
`--ui-bg-*` directly as color tokens, and document what `info` is used for.

## 9. Radius tokens are tiers, but many components still hard-code radii

Setting all three radius tokens to `0px` did not make the UI square: blank's
stylesheet and several shared components use literal `999px`, `rounded-full`,
`28px` composer radii, `calc(var(--md-border-radius-large) + 12px)`, etc.
A theme that wants a different shape language must hunt these down.

*Suggestion:* add a `borderRadiusPill` (or `--app-radius-pill`) token and use
it everywhere `999px`/`rounded-full` means "pill", so square systems can set it
to 0 while keeping true circles (avatars, radios, spinners) as `50%`.

## 10. Hard-coded fallback theme lists

`DashboardThemeSelector.vue` and `pages/admin/themes.vue` fall back to a
literal `[retro, blank]` list when the theme plugin isn't ready, so any other
theme (cyberpunk, carbon) disappears in that state.

*Suggestion:* use `GENERATED_THEME_METADATA` as the fallback.

## 11. Theme-specific tests are copies with hard-coded paths

`blank/__tests__/design-scale.test.ts` and `mobile-control-sizing.test.ts`
hard-code `app/theme/blank` and blank's token names. Forking copies them
verbatim; they then test the fork against blank's design rules.

*Suggestion:* a shared, parameterized theme-conformance suite that iterates
`GENERATED_THEME_METADATA` (min font size, mobile touch targets, contrast),
with each theme supplying its own expected scale.

## 12. Docs drift

`app/theme/README.md`'s "minimal example" is named `blank`, `isDefault: true`,
and uses IBM Plex Sans with blue colors, which matches neither blank (system
UI font, near-black primary, not default) nor any shipped theme.

## 13. `focus.ringOffset` rejects negative lengths

Carbon draws focus *inside* the control (`outline-offset: -2px`). The theme
validator rejects `-2px` (`THEME_025: must be a safe CSS length`) and the dev
launcher exits with code 1. That error only appears in the launcher log;
the inset focus had to be re-implemented per recipe with `-outline-offset-2`.

*Suggestion:* accept negative lengths (bounded, e.g. -4px..8px) for
`ringOffset`, and surface theme validation failures as a dev overlay warning
rather than a hard launcher exit.

## 14. Core components hard-code colors as `!important` utilities

Example: `SidebarHomePage.vue`'s welcome buttons use
`bg-[color-mix(in_srgb,var(--sb-welcome-accent)_6%,var(--md-surface))]!` and
`rounded-[var(--md-border-radius,12px)]` inline. Tailwind 4 puts these in
`@layer utilities`, and for `!important` declarations a *layered* rule beats an
*unlayered* one. So a theme stylesheet's `!important` override silently loses,
and the theme must wrap its overrides in `@layer utilities { … }` to win. This
is surprising and undocumented (blank's stylesheet discovered it ad hoc for
`UCard`'s `ring-0!`).

The same effect hits theme `overrides`: a generic recipe with `w-full!` (for
the rail buttons) leaked into the sidebar toggle because both used a shared
config, and no stylesheet rule could undo it.

*Suggestion:* move core color/radius decisions to variables or theme targets
(`data-theme-target`) rather than `!important` utilities, and document the
layer rule in `themes/styling.md`.
