# Agent artwork

The app ships rendered WebPs and a local 3D module for animated Home tiles. Chat builds without sibling projects and works without WebGL.

For art changes, run `node scripts/agent-birds/render.mjs` from the chat worktree. It uses Playwright Chromium, the existing `../../bird-studio` installation and `../../brand/or3-egg/hatch`. Set `BIRD_STUDIO` and `OR3_HATCH` to override their paths. Use `--add-only` to render just new recipes and refresh the thumbnails. Review the rendered poses and remove superseded files after changing the manifest.

Recipes were frozen from Bird Studio a01d578, with props and accessories removed and speed set to one. Rosie and Lilac use Studio's randomBird with seeds 538 and 1388 and the hatch project's seeded generator. The legacy birds Pebble, Mango, Misty, Mochi, Juno, Fern, Coco and Sunny use the same randomizer with seeds 198, 708, 1048, 1558, 1898, 2068, 2408 and 2578. The other recipes use Studio presets. The four provider defaults reuse their existing pose strips. The picker only needs the small portrait files. Keep IDs stable. Use a new ID for a different character.

The exporter generates the preset list and the legacy hatch IDs. Keep these IDs valid for saved birds.

Hatch runs Bird Studio’s randomizer in a dedicated worker on the host. The worker and exporter share the portrait poses in `packages/bird-core`. Each preview renders two frames. Keep saves them and the recipe before starting the full motion strip. The host resumes interrupted exports on demand from the encrypted recipe. Finished birds and linked devices use cached images without running the worker.

After changing the randomizer or shared rendering code, run `node scripts/agent-birds/worker.mjs` with the same Studio installation. Ship the generated worker and `app/components/agents/bird-worker.json` together. Remove the superseded worker after verifying the new one.

Use `--egg-only` to regenerate the egg without re-rendering the birds. The still and the animation use 384 px frames sampled from a 768 px render for the 11rem Retina stage. Only Hatch loads the full animation.

The exporter renders a 32-frame shell pass from the branding viewer’s upright egg at 2.75 seconds. It omits the viewer's bird and drops the cup so the app can reveal any portrait. Check the extraction points if the viewer changes. The original art projects are read-only inputs.

Run `bunx vitest run scripts/__tests__/agent-birds.test.ts` to check catalog parity, dimensions, hashes and byte budgets.

## Whole birds on Home

Run `node scripts/agent-birds/full-birds.mjs` from this worktree to refresh the Single agent artwork. It uses the same offline Studio installation and Playwright Chromium as the portrait exporter. The original Studio cast keeps its accessories and props. Seeded hatches and the five newer characters use their frozen recipes. For a custom hatch the saved portrait is the first paint and fallback.

The WebP is the first paint and fallback. Each transparent WebP contains 11 horizontal 288px square frames and weighs at most 160 KiB. Frame 0 is neutral. Frames 1 and 2 close the eyelids. Frames 3–5 turn left and 6–8 turn right. Reverse each sequence to return to neutral. Frames 9 and 10 are the sleeping bird at rest and breathing in. Use frame 0 or 9 for reduced motion. The exporter crops once across all poses to keep the feet in place.

Check `app/components/agents/full-birds.json` and commit the matching WebPs together. Remove superseded images after review. Only the picture in use loads on Home. The personal picker can show the other agents’ pictures when opened.

### Live motion

Run `node scripts/agent-birds/home.mjs` with the same Studio installation to regenerate the standalone ES module and `app/components/agents/bird-home.json`. Ship the catalog with its matching `public/agent-birds/home-<hash>.js`. The module bundles the Three.js license, the Studio rig and the built-in Home characters. It has no external imports. The exporter measures the animated mesh across a full cycle and uses one fixed camera crop per built-in bird.

Call `createHomeBird(canvas, id, phase)` with a fresh canvas, the character key from `full-birds.json` and a stable tile phase from 0 to 1 (default 0.5). Set the canvas backing dimensions and await `prepare()` before the first paint to let the GPU compile shaders while the WebP remains visible. Disposing during preparation cancels the wait. The host calls `paint(elapsedSeconds)` while the tile is visible and `dispose()` when it retires the canvas. The bird starts upright with small glances and blinks. The first blink peaks at 3.56 seconds and repeats every 5.2 seconds outside the peck. Each tile plays just the final strike of Studio’s peck at half speed. Contact falls at multiples of `30 + 30 * phase` seconds. The rig keeps the toes planted throughout.

For an active custom hatch use `createHomeBird(canvas, id, phase, appearance)` with the saved `custom-<uuid>` ID and `session.loadBirdAppearance(id)` result. The session shares the authorized portrait request with other views. Both ends check the visual fields in `packages/agent-connector/src/contracts/bird-appearance.ts`. Review these fields against Studio when changing the hatching worker. The renderer measures the custom rig once at setup to fit the crest, wings, tail and feet. For reduced motion, paint at zero once. If an older host only provides a portrait or WebGL is unavailable, use that same portrait.
