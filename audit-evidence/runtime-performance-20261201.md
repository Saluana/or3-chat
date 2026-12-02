# OR3 runtime performance audit

Measured December 1, 2026 on macOS arm64 with Chrome 158.0.8127.107 and Bun 1.3.14. The host baseline was `366730dee392`. The Convex and SQLite baselines were `1bbb62f` and `53d3a2d`. Each repository has its own `perf/runtime-audit` worktree.

## Live OpenRouter

Five browser sends per model per build used the same short arithmetic prompt. Each send opened a fresh private browser context, selected the requested alias in OR3's model catalog, and used the normal composer and streaming endpoint. Runs alternated build order. The timer started on the Send click and stopped when the assistant first displayed nonempty text. All 30 calls returned HTTP 200, rendered the correct answer, supplied a distinct OpenRouter generation ID, and ended with `stop`.

| OpenRouter alias | Model that served every request | Baseline median | Candidate median |
| --- | --- | ---: | ---: |
| `~openai/gpt-luna-latest` | `openai/gpt-6-luna` | 1,074 ms | 1,017 ms |
| `~deepseek/deepseek-flash-latest` | `deepseek/deepseek-v4.1-flash-1017` | 1,445 ms | 1,520 ms |
| `~anthropic/claude-haiku-latest` | `anthropic/claude-haiku-5.5` | 1,088 ms | 1,113 ms |

OpenRouter rejected the exact Luna 6.1 ID with HTTP 400. The approved Luna Latest alias served GPT-6 Luna throughout. Live timing ranges overlapped for every model. Five pairs support comparison of these runs and give limited precision for estimating a change in provider latency.

A separate six-generation run started both servers with empty caches and counted actual upstream OpenRouter catalog requests. Selecting Luna, then DeepSeek, then Haiku required **three catalog downloads on baseline and one on candidate**. The candidate reuses capacity metadata scoped to credential, provider, and endpoint. Missing models trigger a new lookup. Individual model cache entries retain their original five-minute expiry.

Run the live browser measurement against two local production servers with an OpenRouter credential available in `OPENROUTER_API_KEY` or through a local env file identified by `OR3_LIVE_ENV_PATH`.

```sh
bun run test:e2e:openrouter-ttft 46251,46252 5
```

The command writes one receipt per send to a timestamped JSON file in `output/playwright/runtime-audit/`. The paired run is in [live-paired.json](../output/playwright/runtime-audit/live-paired.json) and the cold-server observations are in [cold-catalog.json](../output/playwright/runtime-audit/cold-catalog.json).

## Page and menu timings

Seven paired runs on loopback used identical production builds apart from the audited changes. The browser cache was disabled for the empty-workspace page-load measurement. The model menu had 500 entries. The populated workspace had 3,000 chats, 300 documents, and 400 saved files. Each mention run checked that the matching chat, document, and file appeared.

| Browser measurement, median | Baseline | Candidate |
| --- | ---: | ---: |
| Empty workspace first contentful paint | 68 ms | 68 ms |
| Empty workspace largest contentful paint observed by readiness | 100 ms | 104 ms |
| Empty workspace ready to type | 184 ms | 186 ms |
| Settings menu | 33.5 ms | 33.8 ms |
| Model catalog opening | 68.9 ms | 68.2 ms |
| Populated workspace ready to type | 187 ms | 179 ms |
| Populated workspace mention menu | 247 ms | 229 ms |
| Threads read by whole-table startup reads | 3,000 | 0 |
| File-metadata transactions during the mention lookup | 401 | 2 |

The model catalog now builds the full-text index on demand. History-tool discovery starts from indexed compaction boundaries. Mentions read posts by type and validate file metadata in one database transaction. Signed-in startup overlaps the session request with loading cleanup modules. Browser paint, settings, and catalog opening showed little change in wall time. The browser recorded no uncaught page errors on the controlled sends. [Paired browser samples](../output/playwright/runtime-audit/local-paired.json)

## Provider and chat processing

| Operation, median | Baseline | Candidate | Improvement |
| --- | ---: | ---: | ---: |
| Convex active-workspace resolution, 1,001 workspaces | 154.28 ms | 1.49 ms | 104× |
| Convex claim of next eligible job, 1,000 streaming jobs | 60.73 ms | 12.40 ms | 4.9× |
| SQLite list of one user's three workspaces, 51,004 membership rows | 1.05 ms | 0.041 ms | 25× |
| SQLite recovery of that user's default workspace | 1.09 ms | 0.077 ms | 14× |
| Prepare a 256 KiB plain-text tool result | 56.54 ms | 2.38 ms | 24× |

Both Convex template packs ran on the same disposable local Convex backend and data. Seven timed mutations per build checked the selected workspace, role, and claim order. Session resolution now reads the selected workspace and its membership directly. Claiming a job stops at the first eligible record in index order. [Convex measurements](../output/playwright/runtime-audit/convex-backend.json)

SQLite used migrated in-memory databases. Fifteen reads per build exercised a user with three memberships while other users shared the same database. The query plan changed from a membership-table scan to an indexed user lookup. A second fixture with 1,000 eligible memberships reduced the largest result returned by the driver during default selection from 1,000 rows to one. [SQLite query plans and timings](../output/playwright/runtime-audit/sqlite-user-scope.json)

Chat preparation reuses history that has already been projected for the provider and rereads it when a durable tool result finishes syncing. Tool storage counts UTF-8 and JSON escapes while slicing the original string. Seven-case round-trip checks covered control characters, non-ASCII text, surrogate pairs, lone surrogates, and empty results. The before-and-after references and individual chunk digests matched in every fixture. [Baseline tool measurements](../output/playwright/runtime-audit/tool-baseline.json) and [candidate measurements](../output/playwright/runtime-audit/tool-candidate.json)

## Verification

The host production build, CI-profile typecheck, documentation checks, 28 affected test files, and the chat-tools suite passed. Three signed-in Chrome journeys covered viewer permissions and session recovery after login and registration. The Basic Auth, Clerk, filesystem, S3, Convex, and SQLite provider suites passed their enabled checks. Filesystem verification used Linux. The SQLite provider also passed 337 integration checks against its pinned host. Convex and SQLite passed their standalone package typechecks. Their development typechecks reproduced the same host runtime-config typing errors on the baseline in `app/db/files.ts` and, for SQLite, `app/db/threads.ts`.

The [replay bundle](../output/playwright/runtime-audit/runtime-audit-evidence.zip) includes the probes, the catalog snapshot, and the measured samples.
