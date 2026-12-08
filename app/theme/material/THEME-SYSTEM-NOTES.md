# Theme system friction found while building Material

Notes collected while forking Blank into the Material (M3) theme. Each item is
something that made the fork harder, less self-contained, or less accurate
than it should be. Ordered roughly by impact.

1. **Core components hard-code Blank.** `ChatContainer.vue`
   (`html:not([data-theme='blank']) .chat-message-list` mask),
   `ChatWelcomeCard.vue` (`html[data-theme="blank"] .welcome-card`) and
   `WorkspaceTemplateEditor.vue` (`.template-publish-ready`, reading
   `--blank-brand-accent`) special-case the Blank theme by name. A fork silently
   loses those behaviours (Material gets the patterned-theme mask fade, for
   example) and there is no capability flag a theme can set instead
   (e.g. `features: { composerFade: true }`).

2. **Icon collections must be registered in `nuxt.config.ts`.** A theme that
   ships its own glyph subset (Blank's Solar, Material's Symbols) has to edit
   three places in the root config: the import, `customCollections`, and the
   `clientBundle.icons` prefix filter. A theme is therefore never a
   self-contained directory. Discovery could pick up
   `app/theme/*/icon-collection.ts` the way it already picks up `theme.ts`.

3. **No behaviour hook for themes.** Material requires pointer-origin ripples.
   Themes can only contribute CSS, overrides and component replacements, so
   the ripple had to be approximated in CSS (centre-origin, via `@property`).
   A small `setup(ctx)`/`onActivate()` with an owner-scoped cleanup handle
   would allow faithful interaction feedback without a parallel plugin.

4. **Color tokens must be literal colors.** `validate-theme.ts` rejects
   `color-mix()`/`var()` for palette entries, so M3 state layers
   (`surfaceHover`, `primaryHover`, `errorActive`, ...) had to be pre-blended
   to hex by hand. They then go stale the moment a user customizes `surface`
   or `primary` in Theme Studio. Allowing `color-mix()` referencing other
   tokens (or deriving hover/active tokens automatically from opacity
   settings) would keep them correct.

5. **Two ladders for the same idea.** Shape is split between the theme's
   three radius tiers (`borderRadiusSmall/borderRadius/borderRadiusLarge`)
   and whatever ad-hoc variables a stylesheet declares. M3 has nine corner
   tokens, typography has 15 roles, motion has 6 easings + 16 durations, and
   elevation has 6 levels; the contract only models 3 of each (and no
   typography at all), so every rich design system ends up re-declaring its
   real tokens in CSS next to the official ones.

6. **The 2,900-line stylesheet is the real theme.** Blank's `styles.css`
   restyles core app classes (`.cm-user`, `.unified-sb-item`, `.page-link-btn`,
   `#top-header[data-sidebar-state]`, `.workspace-chrome`, ...) with
   `!important` and specificity escalations. None of those classes are a
   documented, versioned contract, so forks inherit a huge surface that can
   break silently when markup changes, and it is hard to know what a "new
   theme" must cover. A list of stable theming hooks (or CSS custom
   properties per surface, like the `--or3-tab-*` set the tab bar already
   exposes) would make themes far smaller.

7. **`!important` layering battles.** Many rules exist only to beat Nuxt UI's
   `!`-suffixed utilities, which requires placing theme rules inside
   `@layer utilities` (see Blank's comments). This is an easy trap for theme
   authors and is not mentioned in the theme docs.

8. **Mobile sizing is duplicated per theme.** Blank's ~500-line mobile block
   (40px touch floors, 16px inputs to stop iOS zoom) is accessibility
   behaviour, not visual identity, yet every theme must copy it. It belongs
   in shared CSS with tokens for the theme to tune.

9. **Theme-local names leak into shared selectors.** Blank's tokens are named
   `--blank-*`; renaming a fork means a mechanical rewrite of ~400 references
   and the theme name in every `html[data-theme='blank']` selector. Theme
   stylesheets could be scoped automatically (e.g. wrapped in the active
   theme selector at build time) so authors write plain selectors.

10. **Tests and fallbacks enumerate theme names.** `theme-app-config.test.ts`,
    the e2e token matrix, `DashboardThemeSelector.vue` and
    `admin/themes.vue` list `blank/retro/cyberpunk` literally, so a new
    built-in theme is not covered by the existing suites unless each list is
    edited.

11. **Rail width is not themeable.** `PageShell.vue` passes
    `:collapsed-width="64"` and `SidebarHeader.vue` writes `width: 64px`
    inline, so a theme cannot adopt M3's 80dp navigation rail; Material had to
    fit the 56×32 active indicator into Blank's 64px rail. Exposing the rail
    width as a theme token (consumed by the layout) would fix this.

12. **Component-scoped CSS a theme has to undo.** `SideMobileBottomNav.vue`
    bakes a raised, circular "Create" FAB (`margin-top: -26px`, primary glow,
    hover lift) into scoped styles, and its destinations get their 54px,
    small-radius, `primary/10` active look from hard-coded class strings.
    M3 forbids a FAB inside a navigation bar, so Material has to cancel each
    property through `cssSelectors`/stylesheet rules. Override classes are
    also concatenated without tailwind-merge here (unlike Nuxt UI recipes),
    so a theme must `!`-suffix every utility it changes.

13. **Hard-coded sub-controls without an override identifier.** The search
    field's shortcut hint (`Ctrl+K`) in `SidebarSearchField.vue` is a raw
    `<button>` with its own fixed classes; a theme can only move it by
    padding the input's `trailing` slot. The `New chat` / `Home` buttons in
    `SidebarChatsPage.vue` are similar (inline primary/5 tint, no identifier).

14. **Shared prose tables double their bottom edge.** `or3-prose.css` gives
    the table wrapper a border *and* lets the last row's cells keep their
    bottom rule, so the bottom edge renders 2px while rounded corners stay
    1px (the corners look faded). Material corrects this in its own
    stylesheet; the shared rule is unchanged so other themes are unaffected,
    but it likely deserves a core fix.

15. **No tokens for the navigation bar or the M3 small/large FAB sizes.**
    The rail's create button and the phone bar's create button are styled
    via unrelated selectors (`button#sidebar.new-chat`,
    `.mobile-nav-create-fab`), so keeping "one FAB" consistent across
    layouts relies on duplicated values.
