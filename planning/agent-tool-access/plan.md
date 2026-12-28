# Agent tool access

## Requirements
- R1. Users choose Off (default), Ask first or Always allow per tool, agent and workspace. Revocation blocks new work and unread results.
- R2. Connected agents discover granted schemas, make validated calls during a fetched inbox request and receive results. Existing plugin, context and workspace restrictions still apply.
- R3. Reuse OR3’s registries and inbox. Tasks owns its tools, data and UI. Ordinary chats and older clients keep working.

## Design
Cloud agent details → signed-in grant selection → SQLite inbox → MCP discovery and call → inline approval when needed → existing client or server executor → scoped result. Use stable MCP entry points for cached clients. Search compact results and fetch schemas on demand. Bind calls to the grant, definition and request. Claim once across devices. Save a checked Always allow choice with the completed call. Show an uncertain outcome after interruption and never replay a write. Client tools need an open chat. Keep operations requiring a native thread unavailable without that context.

## Tasks
- [x] 1. Replace the unreleased item format with generic permissions and one-use calls. Test races and revocation. R1–R3
- [x] 2. Wire MCP discovery, invocation and results to the existing registry checks. Test invalid arguments and isolation. R2
- [x] 3. Add agent settings and inline review. Remove task logic from the host. R1, R3
- [x] 4. Verify built-in and plugin tools with Hermes, check mobile, update guides and run focused checks. R1–R3
