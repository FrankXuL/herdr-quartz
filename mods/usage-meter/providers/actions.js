// Which buttons a provider's card may show. No herdr import, so node can test it.
//
// A provider's output (a command's stdout, an HTTP response) is data: it may
// offer "copy" (text to the clipboard) and "url" (an http(s) link) buttons.
// Only custom-providers.json, which the person wrote, may run a program: a
// "paste_token_file" action there runs its command with the clipboard saved to
// a private temp file. Output may show such a button only by naming the id of
// one declared in the config; the command and args always come from the config.

const LINK = /^https?:\/\//i;

function clean(a) {
  if (!a || typeof a !== "object") return null;
  const base = {
    id: typeof a.id === "string" ? a.id : "",
    label: String(a.label ?? a.id ?? "Action"),
    ...(typeof a.copiedLabel === "string" ? { copiedLabel: a.copiedLabel } : {}),
    ...(typeof a.hint === "string" ? { hint: a.hint } : {}),
    ...(a.primary ? { primary: true } : {}),
    ...(a.subtle ? { subtle: true } : {}),
  };
  if (a.kind === "copy" && typeof a.text === "string") return { ...base, kind: "copy", text: a.text };
  if (a.kind === "url" && typeof a.url === "string" && LINK.test(a.url.trim())) return { ...base, kind: "url", url: a.url.trim() };
  if (a.kind === "paste_token_file" && typeof a.command === "string" && a.command.trim()) {
    return { ...base, kind: "paste_token_file", command: a.command, args: Array.isArray(a.args) ? a.args.map((x) => String(x ?? "")) : [] };
  }
  return null;
}

// output: the provider's `actions`; config: the spec's `actions` from custom-providers.json.
export function safeActions(output, config) {
  const trusted = (Array.isArray(config) ? config : []).map(clean).filter(Boolean);
  const byId = new Map(trusted.filter((a) => a.id).map((a) => [a.id, a]));
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(output) ? output : []) {
    const a = clean(raw);
    if (!a) continue;
    // A program to run: only the config's, under that id.
    const use = a.kind === "paste_token_file" ? byId.get(a.id) ?? null : a;
    if (!use || (use.id && seen.has(use.id))) continue;
    if (use.id) seen.add(use.id);
    out.push(use.kind === "paste_token_file" ? { ...a, ...use } : use);
  }
  // Declared in the config but not offered by the output: still shown.
  for (const a of trusted) if (!a.id || !seen.has(a.id)) out.push(a);
  return out;
}
