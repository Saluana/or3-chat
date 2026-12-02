# Tasks

## 1. Reproduce in the browser

- [ ] 1.1 Extend the request capture in `tests/e2e/connectors-static.spec.ts` to reproduce the issue and attach a repeatable result. R1, R4
  - Done when the current code fails the message-prefix comparison after reload at the first grouped call. The fixture also checks same-round call order, the final answer position, tool definitions, and execution count.

## 2. Write and replay foreground round metadata

- [ ] 2.1 Add optional round and position fields to the persisted call type and transcript. Set the fields from the foreground loop’s outgoing call list, including pending and failed calls. R1, R2
  - Done when every stored call from the browser scenario carries the expected round, position, and offset.
- [ ] 2.2 In `splitReplayedToolTurns`, replay valid annotated calls in round order. Retain the existing offset behavior for older or malformed turns. R1, R3, R4
  - Done when the browser regression passes and existing legacy and edited-text replay checks still pass.

## 3. Carry round metadata through background jobs

- [ ] 3.1 Extend the background tool state and job transport. Capture the metadata before running a tool, keep it on checkpoint and resume, and copy it into the assistant row through the existing attachment flow. R1, R2
  - Done when a resumed job retains its saved call positions, the next new round gets a new number, and the applied assistant row contains the same metadata.

## 4. Verify and review

- [ ] 4.1 Run the targeted connector browser regression, the existing message builder and background tool checks, and one typecheck. R1, R2, R3, R4
  - Done when request capture shows an identical prefix, zero extra tool executions, and the compatibility and checkpoint checks pass.
- [ ] 4.2 If a live comparison is run, record the model snapshot, provider, prompt tokens, cached tokens, and cost for the final tool-loop request and follow-up. R4
  - Done when the comparison records the observed cache reads separately from the deterministic prefix check.

## Traceability Matrix

| Requirement | Component | Tasks |
| --- | --- | --- |
| R1 | Foreground and background tool loops, history builder | 1.1, 2.1, 2.2, 3.1, 4.1 |
| R2 | Stored call metadata, transcript, job checkpoint and attachment | 2.1, 3.1, 4.1 |
| R3 | History builder compatibility path | 2.2, 4.1 |
| R4 | Request-capture fixture | 1.1, 2.2, 4.1, optional 4.2 |

## Definition of Done

The captured follow-up reuses the original tool-loop message prefix, including equal-offset rounds. Verification covers foreground, background resume, historical replay, and execution counts. The scoped checks and typecheck pass.
