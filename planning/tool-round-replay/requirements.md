# Requirements

## Introduction

OR3 sent five separate tool rounds during a theme-change request, then grouped their calls into one assistant message when building the next request. OpenRouter reported 7,790 cached tokens on the last request of the tool turn and zero on the follow-up. Preserve the original tool rounds so a follow-up has the same prompt prefix where the existing history is unchanged.

## Context

OR3 is a Nuxt and TypeScript application managed with Bun. Foreground streams persist tool metadata on the assistant message. Background jobs persist call state and pass it through the browser attachment flow. Both feed the same transcript and OpenRouter message builder, which currently infers tool rounds from text offsets. Playwright connector fixtures can capture the actual provider request bodies.

## Assumptions

- Apply the new replay behavior to assistant turns with complete, valid round metadata. Existing turns use the current replay behavior.
- Use unchanged history, tool definitions, and model settings for the prefix comparison. The provider determines actual cache hits.
- Cover both foreground and background producers because both feed the same history builder.

## Out of Scope

- Provider routing and cache settings, tool selection, and tool-result size policy.
- Recovering tool-round boundaries for historical turns that lacked them.

## Requirements

### R1 — Preserve tool rounds

- R1.AC1 — When an assistant issues calls in successive rounds at the same text offset, replay shall emit a distinct assistant message and matching result set for each round.
- R1.AC2 — When a round contains multiple calls, replay shall preserve the outgoing call order and match each result by call ID. The final assistant text shall follow the final result.

### R2 — Keep boundaries through persistence

- R2.AC1 — When a new foreground or background tool turn is loaded again, its round numbers, within-round positions, and text offsets shall survive.
- R2.AC2 — When a pending call resumes after a checkpoint, it shall retain its recorded position and continue using the existing execution receipt and approval flow.

### R3 — Read older or incomplete turns

- R3.AC1 — If a turn lacks valid round metadata for every call, replay shall follow the existing offset-based behavior for that turn.

### R4 — Prove the prefix matches

- R4.AC1 — In the browser regression, the follow-up after reload shall contain the same ordered message prefix and tool definitions as the preceding live request. The fixture shall include separate rounds with no visible assistant text between them and a batch containing more than one call.
- R4.AC2 — The fixture shall observe exactly the original tool executions. Sending the follow-up shall add zero tool executions.
