# Opt-in gateway sync fairness

Set `NUXT_PUBLIC_SYNC_FAIR_LIMITS=true` on an isolated Nitro gateway first. This is off by default. Push, snapshot, GC, direct providers and anonymous requests keep their existing policy. Explicit operator limits for reads or receipts take precedence.

| Authenticated operation | Per installation | All installations on one account | Legacy requests without a valid installation hint |
| --- | ---: | ---: | ---: |
| Incremental reads | 45/min | 180/min | 120/min shared legacy lane |
| Cursor receipts | 20/min | 72/min | 60/min shared legacy lane |

The installation hint is the existing per-browser ID shared by tabs. It is not a credential. Only authenticated workspace requests are considered; even a new hint counts against the account ceiling. The server bounds the number of active installation lanes and does not evict live ceilings to make space. Old clients keep a legacy lane with the original limits, but those requests share the new account ceiling too.

After committing a subscription page locally, the same-origin gateway client sends the newest durable cursor at most once per eight seconds. It does not delay installing changes. It cancels the queue on subscription teardown or a new snapshot, resumes from the durable cursor on reconnect, and respects `Retry-After` when receipt traffic is throttled. Bootstrap completion still acknowledges immediately.

**Rollout gate:** the limiter is process-local, like the existing sync limits. Do not interpret these ceilings as deployment-wide on multiple gateway instances. Before enabling for real accounts, test the exact build with four signed-in browser profiles, rolling legacy clients, background/foreground resume and the intended instance topology. Compare normal workloads and the noisy-installation case at the same account ceiling. Disable the flag to restore the previous limits and synchronous receipts.
