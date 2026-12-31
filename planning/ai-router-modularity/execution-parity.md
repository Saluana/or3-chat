# Chat execution parity, 30 December 2026

The comparison starts at `18d7e9df246cf519832f98c4505f8565431547eb` on
`refactor/consolidate-ai-execution`. The Phase 0 audit used a different checkout.
The fixtures use synthetic messages, disposable stores and scripted responses.

## Ownership

| Path | Shared work | Behavior kept local |
| --- | --- | --- |
| Native send, Retry and Continue | `openRouterStreamWithRetry` forwards events and closes the provider on early exit. The first event rules out automatic replay, even if it is a tool call. | The foreground controller owns durable acceptance, revision checks, cancellation, tool admission and persistence. Continue owns overlap removal. |
| Background chat and tool rounds | `openBackgroundModelStream` checks project access, cancellation and lease on every POST. `createBackgroundOutput` reduces decoded events, flushes progress and preserves partial output on failure. | The plain path opens the response before consumption. The tool loop opens each round inside its failure boundary, parks calls and commits checkpoints. A confirmed credit refusal can retry the default allowance only under the existing policy. |
| Document AI | `copyToolCalls`, `toolResultMessage` and the synchronous text estimate also serve chat. | Document AI trims prose, omits empty assistant content, supplies an empty-result fallback and prunes older tool payloads. Its seed check doubles the estimate and reserves 4,096 tokens. Native admission measures the projected body and can reuse a matching measured prefix. |
| Delegated chat and browser tools | Resumption appends the same model-facing tool result as native execution. | The coordinator still verifies child settlements and checkpoint order. The browser result route still verifies the claim and retains the full result before acknowledging it. |
| Linked and cloud agents | No new shared execution code. | Connector journals and cloud inbox turns have their own outcome checks, cancellation and retry rules. An uncertain send needs reconciliation before another execution. |

## Limits on consolidation

- OpenAI Responses bounds complete frames, ignores `[DONE]` and needs a terminal response event. Tool calls and usage come from that response. OpenRouter bounds lines and joined data, accumulates tool deltas, and can accept a finish reason followed by a final usage line at EOF. Keep separate decoders. Any change needs independent evidence for byte limits, refusal, interruption and accounting.
- Keep the foreground proxy metadata projection separate. Its field list differs from the background admission list. Verify the accepted request schemas and upstream bytes for both routes before sharing that boundary.
- Usage still describes the transmitted configuration. Browser attachment identities, tool revalidation and server-side admission run at different points. A future change must compare wire payloads and prefix hashes for attachments and revoked tools.

## Reproduce

Use Node 24 and Bun with the locked dependencies. From the repository root,
run the focused fixtures before and after the production changes. The job
authorization tests use a temporary loopback HTTP listener.

```sh
bun run test --maxWorkers=1 provider-streams.test.ts openrouterStream.test.ts \
  foregroundStream.test.ts documentAiAgentLoop stream-handler.tools.test.ts \
  server/api/jobs/__tests__/authorization.test.ts
bun run test --maxWorkers=1 shared/openai/__tests__/contracts.test.ts \
  parseOpenRouterSSE.test.ts normalized-stream-reducer.test.ts request-usage.test.ts \
  context-budget.test.ts useAi.context-admission.integration.test.ts \
  foreground-usage.integration.test.ts continue-usage.integration.test.ts \
  agent-send-recovery.test.ts agent-tools.integration.test.ts
node scripts/compute/heavy-lock.mjs -- bun run type-check
```

Use the Basic Auth and SQLite test profile from the checks workflow for the
type-check in a fresh checkout. No live inference, real credentials or production
data are needed. To roll back, restore the changed production callers and helpers
together and rerun the same fixtures. No database, checkpoint, provider, or
configuration migration is involved.

## Local results

Node 24.24.0 and Bun 1.3.14 ran the checks serially. The five edited test
files passed all 186 cases with the module cache disabled on both versions.
For the baseline, a Vitest pre-load hook read the modified production modules
from `git show HEAD:<path>` while keeping the new tests in place.

The broader run passed 792 tests across 30 files. The job authorization suite
passed another 80. Changed-file lint and the app, shared, server and Node
type checks passed. The type check used synthetic Basic Auth and SQLite
settings with file storage disabled. Browser journeys and live provider
behavior were outside this offline run.

One optional Workflows test was skipped in the standard run. With
`OR3_WORKFLOWS_SOURCE` pointing to the sibling package's
`src/core/send-hooks.ts` and that package included in Vite's filesystem
allowlist, the test failed on both versions at
`useAi.context-admission.integration.test.ts:1482`. It expected
`unavailable` and received `context_full`. The available source registers
`ai.chat.messages:filter:before_send`. The fixture expects
`ai.chat.send:filter:prepare` to reject the unavailable workflow before
native admission. Recheck with a Workflows revision implementing the paired
prepare/commit contract before claiming cross-package compatibility.
