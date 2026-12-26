# Runtime and security

This reference is for operators and authors who need to understand permission
review, package activation, and recovery. Use [Install and manage plugins](/documentation/plugins/install-and-manage)
for the ordinary UI workflow.

## Operator configuration

Managed deployments should follow the existing [Cloud configuration](/documentation/cloud/configure)
and the repository's `docs/cloud-updates.md` workflow. These are advanced configuration keys, not a replacement installation
procedure. Restart or redeploy through that workflow when build-time config changes.

| Variable | Purpose / default |
| --- | --- |
| `OR3_MARKETPLACE_REGISTRY_ORIGIN` | Trusted HTTPS registry origin without a path |
| `OR3_MARKETPLACE_INSTALL_ENABLED` | Exactly `true` permits registry acquisition; off by default |
| `OR3_MARKETPLACE_RELEASE_KEYS` | Trusted Ed25519 release-key JSON: `keyId` and public JWK |
| `OR3_MARKETPLACE_MAX_ARTIFACT_BYTES` | Per-acquisition download limit, 128 MiB by default |
| `OR3_MARKETPLACE_RESERVE_BYTES` | Disk space reserved for the instance, 64 MiB by default |
| `OR3_PLUGIN_MODULE_LOADER_V2_ENABLED` | Enables immutable package execution; off by default |
| `OR3_PLUGIN_MODULE_LOADER_V2_WORKSPACE_IDS` | Optional workspace allowlist for package loading |
| `OR3_PLUGIN_ISOLATION_ENABLED` | Enables contained client execution; off by default and required for portable packages |
| `OR3_HOOK_ENGINE_V2_ENABLED` | Selects the current hook engine at process start; off by default |
| `OR3_PLUGIN_RUNTIME_V2_ENABLED` | Browser/compatibility manager, on by default; does not itself enable package loading |
| `OR3_PLUGIN_RUNTIME_V2_WORKSPACE_IDS` | Optional manager workspace selection |
| `OR3_DISABLE_NON_CORE_PLUGINS` | Startup safe mode that prevents non-core discovery/execution |
| `OR3_PLUGIN_CONNECTION_SECRET` | Encryption key for plugin connections |
| `OR3_LIBRARY_LINK_SECRET` | Separate encryption key for personal Library links |

A release-key entry has this shape; replace the placeholders with the actual
trusted public key, never a private signing key:

```json
[{ "keyId": "registry-key-id", "publicJwk": { "kty": "OKP", "crv": "Ed25519", "x": "base64url-public-key" } }]
```

Portable model-backed features additionally need a provider credential in the
host's provider configuration and an approved model/price catalog:

```text
OR3_PLUGIN_ALLOWED_MODELS=<model-id>
OR3_PLUGIN_MODEL_PRICES={"<model-id>":{"promptPerMillion":0.2,"completionPerMillion":0.6}}
```

Use actual model IDs and verified provider prices. Unpriced models are refused;
an empty allowlist means no approved models. IDs starting with `@openai/` (for
example `@openai/gpt-5.4-mini`) use the direct OpenAI router with
`OR3_OPENAI_API_KEY` and `OR3_OPENAI_BASE_URL`; other IDs use OpenRouter. Each
call's request and key go only to its model's router, and the OpenAI key is
resolved only when the allowlist names an OpenAI model. Containers map model/secret values
to their `NUXT_ADMIN_*` runtime overrides at startup. Provider charges belong
to the configured account and are attributed to the acting plugin.

## Host access checks

Operator runtime restrictions also gate server activation and capability calls.
Safe mode and a disabled runtime loader prevent activation. Immutable packages
and legacy V2 manifests additionally require the V2 module loader and an allowed
workspace. Every capability/settings authorization rechecks these restrictions;
a denied existing activation is revoked before dispatch. Approved grants do
not override these operator settings.

Host setup reads and writes require `plugins.manage`. Owners can configure an
installed current package before starting it. Runtime settings reads, package
samples and first actions require an enabled plugin, permission to use its
selected release, and an operator runtime policy that allows the workspace.
Runtime writes require a live activation for the selected package and its
approved `settings.write` grant. Portable first-action plans select
`slot=current`, including when a document is selected. A selection handle
belongs to the acting user's live activation of that release in that workspace.

Marketplace keeps installed packages visible when runtime policy withholds their
descriptor. Installed explains disabled execution or workspace allowlist
restrictions; unavailable version metadata is not an absent installation or a
claim that the catalog's newest version is selected. A site administrator must
review the restriction before the plugin can run.

Package HTML assets download as opaque attachments. SVG images keep their image
MIME type for embedding, with attachment and sandbox headers for direct
navigation. These active document responses are not cached; JavaScript modules
and ordinary images retain their existing loading and cache behavior.

In SSR mode, host UI registries coalesce plugin access checks from the same
render into requests containing at most 50 plugin IDs. The host endpoint
accepts repeated `pluginIds` query parameters and returns
`{ decisions: { [pluginId]: decision } }`. The existing single `pluginId`
request continues to return one decision. Responses use `Cache-Control:
no-store`.

Each plugin still passes the existing server access policy. Installed-plugin
inventory and the workspace enabled-plugin list are shared only within that
request; plugin settings are checked individually. Client decisions remain
scoped to the current user, workspace, role, and entitlements. A failed or
incomplete response applies a ten-second retry cooldown per unresolved plugin
so reactive UI updates cannot create a request loop. Local gate evaluation
remains immediate, and protected server operations enforce their own access
checks.

## Packages and permission review

Acquisition resolves a plugin and exact release from the configured registry;
it does not accept caller-chosen package URLs. Before selection changes, the
server verifies signed metadata, the advisory checkpoint, archive bytes,
canonical package tree, manifest, and effective authority. It checks disk
capacity, host/runtime support, workspace access, setup, and state compatibility.

The runtime supports reviewed trusted-host code and contained portable clients.
Trusted code runs in the host page/server; reviewed SDK permissions do not turn
it into a sandbox. Portable plugins run in an opaque-origin sandboxed frame
hosting a worker. The host window does not evaluate portable publisher code.
There is no fallback from unsupported isolation to trusted execution.

Managed public installations allow same-origin framing only for the host-owned
portable sandbox and streaming-export bridge. The proxy preserves the portable
route's own containment CSP, including its opaque origin, hash-authorized relay
and denied direct network access. Other app documents continue to deny framing.
Custom reverse proxies must preserve that route policy instead of replacing it
with the app's CSP or applying `X-Frame-Options: DENY` to every response.

Permissions are workspace-specific, while selected code is instance-wide.
Every enabled workspace must pass update preflight. Approvals can carry forward
when access is unchanged or narrowed. Adding a destination, path, method, scope,
write, hook, feature, dependency, or changing trust can expand authority and require
fresh approval. Engine ranges are signed compatibility metadata, checked by the
host; they do not by themselves expand workspace access. Runtime activation
handles are separately generation-bound and invalidated on replacement.

Review is bound to the exact candidate/authority shown. A changed selection or
workspace set invalidates an impact review. An update does not broaden access
or enable disabled workspaces by implication. A setup/state blocker preserves
the currently selected version.

## Browser checks and activation

Client packages require exact-package browser evidence before promotion.
Portable checks activate the candidate in the contained runtime. Trusted-host
checks verify entry bytes, the host Vue ABI and import mapping, then run `setup`
with live host services denied. The check validates commands, client tools,
dashboard cards, sidebar sections and panes without invoking handlers or
mounting components. Other host operations during setup block qualification. This runs trusted code in
the host browser and is not a sandbox. Normal activation runs `setup` again after
promotion and enablement. A server check alone does not prove client startup.
See [trusted-host browser checks](/documentation/plugins/install-and-manage#trusted-host-browser-checks)
for the limits of this check.

The live host Vue render proof loads a precompiled same-origin module through
the host import map. It runs under the managed production CSP without `blob:`
scripts or `unsafe-eval`.

The managed release browser smoke runs through the candidate package's actual
Caddy configuration. In Chromium and mobile WebKit it verifies a portable module's frame/worker
message roundtrip and opaque origin; it also checks that the proxy retains the
containment policy and ordinary-page framing denial. Screenshots, traces and
the JSON receipt are retained with candidate evidence. This transport check
does not replace each installed package's activation check.

Installed, workspace-enabled, and browser-running are separate states. The UI
checks the exact package digest, not just a version string. An activation check
never proves a paid feature or workflow succeeded. Portable code starts when its
surface is needed rather than starting every worker during manifest refresh.

Portable plugins support Chromium and WebKit, including iPhone Home Screen
apps. Workspace installation carries across devices. Each browser still checks
compatibility and starts its own isolated worker. Test containment, startup,
contributions and teardown on each supported engine before shipping changes.
Static hosts cannot run mediated package capabilities.

## Containment and budgets

The portable boundary denies direct host DOM, cookies, browser storage,
IndexedDB, unmediated fetch/WebSocket, remote imports, navigation, clipboard,
and other browser authority. Approved capabilities are host calls. UI is
validated data rendered with host components; Markdown is sanitized.
These are application runtime bounds, not OS CPU/memory isolation.

| Current bound | Value |
| --- | --- |
| Message | 256 KiB; depth 32; 20,000 values |
| Single result / total activation output | 1 MiB / 4 MiB |
| Calls / concurrent calls per activation | 1000 / 8 |
| Worker events | 200 per second, 10,000 per activation, 32 simultaneous contributions |
| Default capability deadline | 10 seconds |
| Paid completion | 10 seconds plus 25 ms per requested output token, up to 105 seconds |
| Image generation | Up to 105 seconds |
| Activation wall clock | 120 seconds plus bounded time for an in-flight paid call |
| UI depth / nodes / text / items | 12 / 1000 / 64 KiB / 12000 |
| AI output per call | 4096 tokens |
| AI spend per acting user/workspace/plugin budget window | $1.00 |

At expiry, a worker with an outstanding paid request refuses new calls while
the request finishes. It has at most 106 additional seconds, including one
second for the last render. Revocation and explicit cancellation still apply.
A host action waiting on a worker with paid capabilities can wait up to 106 seconds.

Ordinary wall-clock expiry can replace a visible activation automatically while
preserving its last view and typed fields. Terminal policy, containment, or quota
failures are blocked; use explicit recovery rather than replaying failed work.
Stale-handle recovery is bounded. Saved plugin storage/settings survive a worker
restart; in-memory plugin state does not.

The server mints an activation handle bound to the user, workspace, generation,
package digest, and approved grants, then revalidates live authority on requests.
Disable, workspace switching, updates, and teardown revoke the relevant handles.
The host admits 120 activation requests per user per minute and keeps up to
32 active handles per user and 4,096 overall. Capacity pressure can replace
the caller's oldest handle. A new user gets a busy response if all slots
belong to others.
Current handle/admission state is process-local; use the qualified single-process
host topology. Replica routing does not provide a shared activation store.

Paid completions reserve worst-case spend in a durable ledger before dispatch.
Restarting a worker cannot reset spent budget. A lost response or timeout is an
uncertain outcome; the host does not automatically replay a completion or
external write. Only a host UI action can mint approval for a protected write,
purchase, credential change, or access change. Plugin/model output cannot approve it.
No production UI currently issues those generic connection approvals.

## Recovery and safe mode

| Situation | Recovery |
| --- | --- |
| Interrupted acquisition | Continue the same recorded operation after resolving its blocker |
| Pending update needs setup | Configure the candidate in the named workspace, then Continue |
| Bad activation | Use Run check or Retry plugin startup; inspect the exact selected digest |
| Need an older version | Review Restore previous version; all enabled workspaces must read its state |
| Need to stop one workspace | Disable; saved data stays |
| Need instance-wide removal | Uninstall; saved data deletion is a separate action |
| Host unsafe to open | Set `OR3_DISABLE_NON_CORE_PLUGINS=true` outside plugin UI and restart before discovery |

Confirm safe mode in the Runtime Inspector. Do not clear data as a startup
repair. Code restoration does not restore a database snapshot or reverse an
incompatible migration. Canceling is available before promotion commits; after
commit the operation reports the selected installation instead of claiming it
was canceled. Package bytes may remain retained after disable or uninstall.

Runner ownership protects a staged acquisition. A timed-out heartbeat alone
cannot prove a remote runner stopped. If a runner cannot be resumed, an operator
must verify the owning host/process is stopped before using the ownership-token
recovery operation; never delete arbitrary locks while runners are live.
Detailed service contracts live under `server/utils/plugins/acquisition/` and
`server/admin/plugins/`.

## Registry trust and key rotation

Signed advisory checkpoints have a monotonic security revision. Older revisions,
equivocation, replay, stale checkpoints, untrusted keys, mismatched bytes, and
quarantined releases are refused. Accepted trust state is durable. A publication
date alone is not trust freshness.

A quarantine blocks new acquisition and activation; it does not remotely unload
an already running release. Disable or uninstall it locally, or update to a
permitted release. User data is untouched. Library purchase coverage does not
bypass signatures or quarantine.

Key rotation is host-update-first: distribute the new public key to every
supported host's trust root while retaining the old key, pretrust it at the
registry, switch the signer, then retire the old key while preserving historical
verification. A signed snapshot carries key status, not new trusted key material.
Pretrusting a key centrally cannot make an older host trust it automatically.

## Local development admission

Unpublished candidates run in a separate loopback-only development host with
local basic-auth, SQLite, and filesystem providers. `bun run dev:plugin --create`
configures the watched host and prints local credentials automatically. The
manual `bun run dev:plugin` path uses its configured local owner credentials.

Admission independently requires a development build, `OR3_PLUGIN_DEVELOPMENT=1`,
a dedicated `OR3_PLUGIN_DEV_PROFILE` for the application data roots, local
providers, a direct loopback connection, authenticated owner, and same-origin
mutation. Production builds reject development admission. Do not share the
profile with production or normal checkout data.

Automatic secret-store setup for a watched plugin creates custody under that
plugin's profile. Existing profiles continue using their saved vault settings;
existing settings and data are not automatically moved. Manual attachment and
instance billing only remain available. See [Cloud credentials and secret
store](/documentation/cloud/secret-store) for those choices.

Once enabled, locally admitted plugins appear in the workspace template editor
on the development host for testing the Plugins & tools picker. Publishing a
template with those selections requires marketplace-approved releases.

Local admission uses labeled development provenance; signed acquisition uses
registry provenance. Both still check package identity, grants, setup, canary,
and state. Development receipts cannot replace independent marketplace evidence.
See [Publish](/documentation/plugins/publish) to exercise a frozen candidate.

## API and implementation map

| Surface | Route family / owner |
| --- | --- |
| Acquire, status, retry, cancel | `/api/admin/plugins/acquisitions` |
| Grants, canary, promote, rollback, uninstall | `/api/admin/plugins/packages/<pluginId>` |
| Site catalog and workspace rollout | `/api/admin/plugins/site-catalog`, `/api/admin/plugins/rollouts` |
| Runtime view | `/api/plugins/runtime-manifest` |
| Setup, first action, sample | `/api/plugins/<pluginId>/setup-plan`, `/first-action`, `/sample` |
| Portable activation and capability bridge | `/api/plugins/isolation/` |
| Redacted support diagnostics | `/api/plugins/diagnostics` |

Plugin-defined V1 and V2 mutation routes require a same-origin browser
`Origin` or `Referer` under the configured proxy policy. This dispatcher has no
cross-origin or webhook exemption. Keep calls on the host origin.

Admin mutations require their authenticated authority and normal same-origin
intent checks; route families are not a shortcut around permissions.
Implementation/qualification references include
`server/admin/plugins/v2-host-capabilities.ts`,
`shared/plugins/isolation/`, `shared/plugins/authority/effective-authority.ts`,
and the committed evidence under `tests/plugin-runtime/evidence/`.
