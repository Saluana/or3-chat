# Official plugins (phase 3)

Three first-party products built with `@or3/plugin-sdk` on the
`or3-portable-client-v1` profile, packaged and reviewed through the ordinary
publisher lane — official identity bypasses no rule.

| Package | Id | First outcome | Offline behavior |
|---|---|---|---|
| [`or3-model-compare`](./or3-model-compare) | `or3.model-compare` | One prompt to several host models, side-by-side, then continue the chosen answer in chat | Explains that no approved model is available |
| [`or3-prompt-workbench`](./or3-prompt-workbench) | `or3.prompt-workbench` | Reusable prompt variables → preview → run → versioned presets | Preview and presets work without a model |
| [`or3-document-utilities`](./or3-document-utilities) | `or3.document-utilities` | Selected content → transform → preview → approved write | Deterministic offline outline |

Each candidate has its own manifest, policy, setup descriptors, tests,
fixtures, license and notices, and an `.authoring/` generator that regenerates
the descriptors deterministically (`--check` fails on drift).

## Offline candidate checks

From a prepared Chat checkout run
`bun --no-install scripts/test/pro-official-candidates.mjs --development`.
The verifier supplies Chat’s local SDK as a build peer and tests the bundled
clients. See the [candidate report](../docs/pro-official-candidates.md) for
the exact inputs, clean checkout check and gaps before distribution. Earlier
archive digests apply only to their original bytes.

Plugin screens describe model availability and local processing in plain language. Model identifiers, configuration controls, and permission requirements remain available where needed for setup.
