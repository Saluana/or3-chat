# Themes overview

Themes control OR3's colors, fonts, icons, backgrounds, controls, and selected
app components. You can customize the current theme without creating a package.

| Your goal | Start here |
| --- | --- |
| Change your own appearance | [Customize your appearance](/documentation/themes/customize) |
| Make an installable visual theme | [Build your first theme](/documentation/themes/first-theme) |
| Add styles, icons, or control recipes | [Style your theme](/documentation/themes/styling) |
| Replace a Vue surface | [Replace app components](/documentation/themes/component-overrides) |
| Distribute or install a theme | [Package and install](/documentation/themes/package-install) |

## Preview themes in Admin

Open **Admin → Themes** and choose **Preview here**. The preview is saved in this
browser and survives reloads; it does not change another user's appearance.
**Previewing here** identifies your browser's choice, while **Site default** marks
the starting theme for people who have not chosen one. The site owner can change
the default or hide bundled themes in **UI & Branding** and save. Reload pages to
apply these choices; no restart is needed. Installing or removing theme code still
requires the supported build/update workflow. See [site configuration](/documentation/cloud/configure).

On source installations that allow theme uploads, use **Import from link** for
a direct HTTPS ZIP download link, or **Upload .zip** for a local file.
Only install from publishers you trust: some themes contain code with access to
your server and its data. Installation still requires the appropriate development
restart or production build. Managed installations show their included themes
and explain why custom uploads are unavailable.

## Built-in themes

Choose **Blank** for simple controls and a quiet background. Use **Tab** to
move through the composer. The focus outline stays visible around the filled
**Send message** and **Stop generation** buttons.

Choose **Liquid Glass** for a floating sidebar, frosted dialogs and clear glass
chat controls. Its tints and motion follow [Liquid Glass UI](https://github.com/bilalgursen/liquid-glass).
Icons are [Hugeicons](https://hugeicons.com). Browsers that support SVG backdrop
filters also bend the page at the edges of controls. While you resize a pane,
the glass stays frosted until the pane settles. Enable reduced transparency
in your system settings for solid surfaces, or reduced motion to turn off
the spring effects.

Choose **Material** for Roboto typography, tonal cards and Material Symbols.
On phones, the theme keeps the default interface scale at 100%. The chat
composer gives each 40px icon button a 48px tap area. The composer stays flat
when focused. A primary-colored caret shows where you’re typing, and a focus
ring appears when you Tab into the editor. Open **Settings → Current
model** in the composer to see the model filters and search field in a bottom sheet.

Choose **Carbon** for square controls and compact toolbars. A blue line
marks the top of the active workspace tab and the bottom of the selected
phone navigation button. Keyboard focus uses a light outline on the dark
header in both light and dark modes.

## Choose an authoring path

**Declarative themes** contain `or3.theme.json`, a manifest, and optional local
CSS/assets. They can define tokens, icons, UI recipes, and overrides without
shipping executable code. Start here for visual themes.

**Trusted-code themes** contain `theme.ts` and can include Vue replacements and
TypeScript helpers. They run as application code and require a trusted source.
A theme is not a plugin sandbox. Both installation paths require an administrator
and build-time discovery; installing a ZIP does not dynamically add a theme to
an existing production bundle.

The source scaffold, `bun run theme:create ocean-dark`, creates a trusted-code
`theme.ts` and README. It does not create a declarative package or its manifest.
The first tutorial explains both how to make a declarative package and how to
preview it in a source checkout.

## Learn in order

1. Build the small two-file theme in [Build your first theme](/documentation/themes/first-theme).
2. Add one feature at a time with [Style your theme](/documentation/themes/styling).
3. Follow [Package and install](/documentation/themes/package-install) for distribution.

Use [Theme reference](/documentation/themes/api-reference) for exact fields and
methods, [Runtime and architecture](/documentation/themes/architecture) for
SSR and persistence, and [Troubleshooting](/documentation/themes/troubleshooting)
when the result differs from your expectation.

## Examples in the checkout

`app/theme/blank`, `app/theme/retro`, `app/theme/cyberpunk`, `app/theme/material`, and
`app/theme/carbon` are trusted source themes. Material and Carbon show how a design
system maps onto the host's typography, motion, focus, layout, and palette tokens. Study their tokens and recipes; copying their TypeScript/Vue files into
a declarative ZIP will be refused. A packaged workspace profile is offered as a
choice, not applied automatically when its theme is selected. See
[Workspace profiles](/documentation/architecture/workspace-profiles).

Material implements Google's Material Design 3. Its stylesheet publishes the M3
system tokens (`--md-sys-color-*`, `--md-sys-typescale-*`, `--md-sys-shape-*`,
`--md-sys-motion-*`, `--md-sys-elevation-*`), it ships Roboto (SIL OFL 1.1) as a
local variable font, and every icon token maps to a bundled `m3-symbols` subset
of [Material Symbols](https://github.com/google/material-design-icons) (Apache 2.0).
