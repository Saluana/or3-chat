# Agent artwork

The app ships the rendered WebPs. No build-time sibling projects or WebGL are needed for chat.

For art changes, run `node scripts/agent-birds/render.mjs` from the chat worktree. It uses Playwright Chromium, the existing `../../bird-studio` installation and `../../brand/or3-egg/hatch`. Set `BIRD_STUDIO` and `OR3_HATCH` to override their paths. Use `--add-only` to render just new recipes and refresh the thumbnails. Review the rendered poses and remove superseded files after changing the manifest.

Recipes were frozen from Bird Studio a01d578, with props and accessories removed and speed set to one. Rosie and Lilac use Studio's randomBird with seeds 538 and 1388 and the hatch project's seeded generator. The legacy birds Pebble, Mango, Misty, Mochi, Juno, Fern, Coco and Sunny use the same randomizer with seeds 198, 708, 1048, 1558, 1898, 2068, 2408 and 2578. The other recipes use Studio presets. The four provider defaults reuse their existing pose strips. The picker only needs the small portrait files. Keep IDs stable. Use a new ID for a different character.

The exporter generates the preset list and the legacy hatch IDs. Keep these IDs valid for saved birds.

Hatch runs Bird Studio’s randomizer in a dedicated worker on the host. The worker and exporter share the portrait poses in `packages/bird-core`. Each preview renders two frames. Keep saves them and the recipe before starting the full motion strip. The host resumes interrupted exports on demand from the encrypted recipe. Finished birds and linked devices use cached images without running the worker.

After changing the randomizer or shared rendering code, run `node scripts/agent-birds/worker.mjs` with the same Studio installation. Ship the generated worker and `app/components/agents/bird-worker.json` together. Remove the superseded worker after verifying the new one.

The exporter renders a 32-frame shell pass from the branding viewer’s upright egg at 2.75 seconds. It omits the viewer's bird and drops the cup so the app can reveal any portrait. Check the extraction points if the viewer changes. The original art projects are read-only inputs.

Run `bunx vitest run scripts/__tests__/agent-birds.test.ts` to check catalog parity, dimensions, hashes and byte budgets.
