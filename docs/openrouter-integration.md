# OpenRouter integration

OpenRouter is the default router; a direct OpenAI adapter (below) proves the
same boundary with a second router. The OpenRouter SDK remains the
compatibility surface for catalog discovery, authentication and trusted
workflow clients.
Title generation and governed plugin completions use the shared text-completion
request and inference runtime around their existing host-owned HTTP operation.
The OpenRouter adapter turns the router/model reference and output allowance
into the existing OpenRouter request shape.

Chat streaming uses raw fetch and `shared/openrouter/parseOpenRouterSSE.ts`
so OR3 controls cancellation, deadlines, incremental reasoning/tool/image
events, and foreground/background persistence. The installed SDK also supports
streaming; OR3's fetch pipeline is an implementation choice.
The foreground tool loop accepts a selected stream operation; its existing
OpenRouter entry point supplies the current operation and credential closure.
The surrounding native chat preparation and compatibility messages are still
OpenRouter-specific.

Tool rounds are unlimited by default. Users can set their own cap in AI Settings.
Instance administrators can configure tool iterations and generated images
saved per response, with lower workspace overrides. These controls apply to
both adapters; see [chat limits](../public/_documentation/cloud/background-execution.md#chat-limits)
for defaults, bounds, and enforcement details.

| Source owner | Contract |
| --- | --- |
| [Inference runtime](../shared/ai/runtime.ts) | Composes request preparation and response decoding with host-authorized I/O; shared message and event types live beside it. |
| [OpenRouter adapter](../shared/openrouter/adapter.ts) | OpenRouter request encoding and streaming/completion decoding. |
| [Selection](../shared/openrouter/selection.ts) and [catalog](../shared/openrouter/catalog.ts) | Legacy model identity and capability interpretation; SDK catalog pagination and mapping. |
| [Client factory](../shared/openrouter/client.ts) | Attribution headers and SDK setup for supported SDK consumers. |
| [SSE parser](../shared/openrouter/parseOpenRouterSSE.ts) | Incremental provider events; the existing event export remains compatible. |
| [Decisions](../shared/openrouter/decisions.ts) | Optional project-memory classifier. It is not a chat completion; callers keep their origin gate, deadline and unclassified fallback. |
| [Provider body](../shared/ai/provider-body.ts) and [chat router](../server/utils/ai/chat-router.ts) | The one router-aware projection admission measures, and the server's per-router credential, endpoint and wire encoding for the stream route and background worker. |
| Trusted `ai.provider()` and workflow server ports | Return the real OpenRouter SDK client from the client factory with origin guards. The installed `or3-plugin-workflows` package owns its model gateway, so workflows are not portable to another router. |

The host retains credential selection, origin checks, context admission, retry
policy, tool execution and persistence. The runtime receives an authorized I/O
closure; it does not expose a credential-bearing proxy. The chat message
builder and existing plugin hooks still use their documented OpenRouter-shaped
message contract. A different production router and its connection/UI handling
are not provided by this refactor.

Project chat requests share a stable prompt opening across routers. Project
instructions, the brief, and required text sources precede conversation history.
OR3 orders required text sources by source ID and appends turn-specific retrieval
after the history. Model adapters still apply their own cache controls.

## Direct OpenAI adapter

`@openai/<model>` IDs select OpenAI. [Models](../shared/openai/models.ts) maps
OpenAI's model list to the catalog shape (capacities from a host table; unknown
model IDs are omitted until their limits are verified) and
[the adapter](../shared/openai/responses.ts) projects chat requests onto the
Responses API. It maps messages and tools to Responses items, translates output
limits, supported sampling and structured-output options, and explicit strict
tool schemas, while preserving the selected reasoning effort with tools. Encrypted
reasoning items are replayed during tool rounds with OpenAI storage disabled.
Titles and plugin text completions still use Chat Completions. OpenRouter routing,
plugin, search and cache-control options are dropped. Keys are resolved per router on the
server (`server/secrets/openai.ts`).

The workspace **fast model** ([shared/ai/fast-model.ts](../shared/ai/fast-model.ts),
stored under the original `ai.title_generation_model` key) names chats and
documents, drives editor autocomplete and extracts project memories. Its router
also runs memory classification and experimental tool selection. The user
can pick a shared OpenRouter decision model in AI Settings, which defaults to
`~perplexity/pplx-decider-latest`. A direct OpenAI fast model uses [OpenAI Decisions](../shared/openai/decisions.ts)
(`POST /v1/decisions`, `gpt-6-luna`). With an OpenAI fast model, OR3 needs no
OpenRouter key; local installs send OpenAI memory inference through the server
with the device key, so it always reaches `OR3_OPENAI_BASE_URL`. Static tool
selection calls the provider directly. Cloud tool selection uses
`POST /api/openrouter/route-tools` with account authorization and resolves
the selected provider's credentials on the server. Plugin
`ai.complete` routes allowlisted `@openai/` models to OpenAI (prices are the
operator's `OR3_PLUGIN_MODEL_PRICES`, for either router). Delegation, model
search and the installed Workflows gateway remain OpenRouter-only; the chat
settings popover shows their controls, and the model variants, disabled for
OpenAI models.

Use the maintained [key and connection APIs](../public/_documentation/auth/reference.md),
[model catalog](../public/_documentation/auth/models-service.md),
[provider message builder](../public/_documentation/auth/openrouter-build.md),
[chat streaming guide](../public/_documentation/utils/openrouterStream.md), and
[error guide](../public/_documentation/utils/errors.md) for usage contracts.
