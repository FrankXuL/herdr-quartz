// What needs the person, for the Dock badge: every agent herdr reports blocked,
// plus the paneless sub-agents that hang under one. A Delegated Session is a
// `--parent` chat host: it has no pane, so it is in terminals() but never in
// agents(), and its errored state needs the person just the same — the same
// account mods/wb-agents draws its "Needs you" sections with.
//
// A sub-agent that does have a pane is already one of agents(): it is counted
// there, never twice.

const NEEDS = new Set(["blocked", "error"]);

export function blockedCount(agents = [], terminals = []) {
  const agentAt = new Map((agents ?? []).filter((agent) => agent?.address).map((agent) => [agent.address, agent]));
  const terminalAt = new Map((terminals ?? []).filter((terminal) => terminal?.address).map((terminal) => [terminal.address, terminal]));
  const underAgent = (terminal) => {
    const seen = new Set([terminal.address]);
    for (let at = terminal.parent; at && !seen.has(at); at = terminalAt.get(at)?.parent ?? null) {
      if (agentAt.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  let count = 0;
  for (const agent of agentAt.values()) if (agent.status === "blocked") count++;
  for (const terminal of terminalAt.values()) {
    if (terminal.state !== "live" || agentAt.has(terminal.address)) continue;
    if (!NEEDS.has(terminal.status) || !underAgent(terminal)) continue;
    count++;
  }
  return count;
}
