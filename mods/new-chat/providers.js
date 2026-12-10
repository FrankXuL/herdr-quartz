function fallbackName(id) {
  return String(id).replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) || "Agent";
}

function knownAgentFor(provider, knownAgents) {
  return knownAgents.find((agent) => agent?.key === provider.id || (provider.herdrApp && agent?.key === provider.herdrApp));
}

/** Registry records, plus Herdr's known-agent report, as rows the launcher can show. */
export function providerChoices(records, knownAgents = []) {
  if (!Array.isArray(records)) return [];
  const known = Array.isArray(knownAgents) ? knownAgents : [];
  return records.filter((provider) => typeof provider?.id === "string" && provider.id.trim()).map((provider) => {
    const id = provider.id.trim();
    const icon = typeof provider.icon === "string" && provider.icon ? provider.icon : null;
    const agent = knownAgentFor({ ...provider, id }, known);
    return {
      id,
      label: typeof provider.label === "string" && provider.label.trim() ? provider.label.trim() : fallbackName(id),
      icon,
      tint: icon ? provider.tint !== false : true,
      letter: typeof provider.shortcutLetter === "string" && /^[a-z]$/i.test(provider.shortcutLetter.trim())
        ? provider.shortcutLetter.trim().toLowerCase()
        : "",
      installed: provider.installed === true || Boolean(provider.resolvedCommand) || agent?.installed === true,
      isTerminal: false,
    };
  });
}

/** Read the same provider list used by the chat host from its installed Registry loader. */
export async function readProviderRegistry({ exec, appHome, node = "node" }) {
  const path = `${appHome}/data/quartz/providers/registry.mjs`;
  const result = await exec(node, [path, "providers", "--app-home", appHome]);
  if (result?.code !== 0) {
    throw new Error((result?.stderr || result?.stdout || "provider Registry failed").trim());
  }
  const providers = JSON.parse(result.stdout);
  if (!Array.isArray(providers)) throw new Error("provider Registry returned no provider list");
  return providers;
}
