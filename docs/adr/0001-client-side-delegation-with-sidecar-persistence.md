---
status: accepted
---

# Client-side multi-agent delegation with sidecar persistence

`runtime/herdr-chat/host/main.js` is a ~170k-line bundled upstream artifact from `ChmaraX/herdr-chat`, and each provider's native session format only stores its own turns. Rather than forking or rewriting the bundled host into a unified multi-provider daemon, we orchestrate Delegated Sessions in `mods/chat` by managing per-session `herdr-chat-host` processes spawned with `--parent <parentHostTerminal>` and persisting a lightweight sidecar manifest under `<appHome>/data/herdr-chat/` (keyed per Chat and primary session file) to record Delegation Run anchors, metadata, `sessionFile` pointers, and result snapshots for timeline restoration across restarts.

## Considered Options

- **Ephemeral in-memory delegations only** — simpler, but delegation cards and cross-agent history disappear whenever a tab closes or Herdr restarts.
- **Custom unified multi-provider host daemon** — owns a single combined log natively, but deeply forks upstream `herdr-chat` and breaks native per-provider `/resume` fidelity.

## Consequences

- Upstream `runtime/herdr-chat/host/main.js` remains untouched and upgradeable; native provider session files remain valid and directly resumable.
- Spawning delegated hosts with `--parent` integrates automatically with `mods/wb-agents` (nested sub-agent tree, context meters, blocked-approval bubbling, and Peek overlay).
- Delegated hosts stay warm while the parent Chat is open (fast follow-ups to existing Delegated Sessions) and are shut down when the parent Chat closes unless promoted to an independent Chat tab; after restart, historical Delegation Runs render from sidecar snapshots and lazily re-launch their host on demand.
- Sidecar records must be scoped to the primary session file so `/new` and `/resume` isolate each primary conversation's delegations.
