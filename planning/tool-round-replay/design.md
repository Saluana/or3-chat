# Design

## Overview

Record each call’s round number and its position in the request sent to the model. Keep the current text offset to split assistant text around tool results. The history builder can then reproduce the same sequence even when two rounds share a text offset.

## Architecture

```mermaid
flowchart LR
    F["Foreground tool loop"] --> T["Stored assistant tool metadata"]
    B["Background tool loop"] --> J["Job snapshot and browser attachment"] --> T
    T --> O["Transcript projection"]
    O --> H["OpenRouter history builder"]
    H --> P["Follow-up request"]
```

- The foreground loop and background job capture the outgoing round and call positions. R1, R2
- The job attachment and transcript projection retain those values. R2, R3
- The history builder validates and replays the rounds. R1, R3
- The request-capture tests compare the live and replayed prompt. R4

## Components and Interfaces

| Component | Change |
| --- | --- |
| `foregroundStream.ts` | At the point where it builds the assistant message from `iterationCalls`, assign one increasing round number and the zero-based outgoing position of each call. Use the same metadata for calls awaiting approval, successful calls, and persisted errors. |
| `server/utils/background-jobs/stream-handler.ts` and `types.ts` | Capture the same values from the outgoing `iterationCalls`. Carry them through the existing tool state and checkpoint, alongside the text offset. Preserve already assigned positions when resuming and start a new round after the highest saved round. |
| `background-job-transport.ts`, `backgroundAttachment.ts`, `uiMessages.ts`, `messages.ts`, and `transcript.ts` | Carry the two optional values from job status or foreground state through stored calls and the canonical transcript to the model projection. Normalize them alongside `text_offset`. |
| `splitReplayedToolTurns` in `messageBuild.ts` | For a valid annotated turn, group by round number, order calls by recorded position, and use the round’s text offset to slice assistant text. Emit the assistant call message and its matching results before the next round. Keep the final text and attachments on the existing replay path. |

The outgoing position comes from `iterationCalls`, after the router moves discovery calls to the end. The order in which streamed calls first enter the UI map can differ.

## Data Models

Add optional non-negative integer fields `tool_round` and `tool_round_position` to the existing call metadata. The round number is local to the assistant turn. Persist through the existing message JSON and background job tool-state payload.

## Error Handling

Use numbered replay only when every call has both values and a usable text offset. Require distinct positions per round, one offset per round, and offsets that stay within the assistant text and never move backward. For older, edited, or partially recorded turns, use the existing offset-based replay. Keep the existing logic for incomplete results, canceled operations, approval, and execution receipts.

## Testing Strategy

Extend the existing connector request-capture fixture. Make two successive rounds share a text offset, put two calls in one round, and include a discovery case whose outgoing order differs from arrival order. Save the last live tool-loop request, reload, send a plain follow-up, and assert deep equality of the entire warm `messages` prefix plus the fixture’s `tools` array. Check that the final answer and the new user message follow that prefix. Verify the tool execution count stays fixed after reload and follow-up.

Use the existing background tool checkpoint checks for save, resume, and attachment. Retain the existing replay checks for older and edited rows. After the deterministic checks pass, an isolated read-only OpenRouter trial can compare prompt tokens, cached tokens, and cost on the same model and provider.

## Design Decisions

- Store positions on the existing call metadata. This also preserves true multi-call rounds when consecutive rounds share the same text offset.
- Keep one assistant row for display and construct provider messages from it at send time.
- Use request equality as the release check for this fix. Provider cache retention and routing can affect the live result.

## Risks & Mitigations

- A background checkpoint can overwrite metadata. Carry the fields through the same state replacements that preserve the offset and exercise resume.
- Incomplete historical metadata can pair a result to the wrong round. Require a coherent annotated turn and retain the existing fallback.
- Differences in message text, tool schemas, or result projection can still change the prefix. Compare the actual outgoing request bodies to catch those differences.
