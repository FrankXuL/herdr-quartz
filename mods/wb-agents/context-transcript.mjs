const DEFAULT_CONTEXT_WINDOW = 200_000;
const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function number(value) {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function firstNumber(...values) {
  for (const value of values) {
    const parsed = number(value);
    if (parsed != null) return parsed;
  }
  return null;
}

function modelId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sameModel(left, right) {
  return String(left ?? "").trim().toLowerCase() === String(right ?? "").trim().toLowerCase();
}

function windowFrom(value) {
  if (typeof value === "number" || typeof value === "string") return number(value);
  const entry = object(value);
  if (!entry) return null;
  return firstNumber(
    entry.contextWindow,
    entry.context_window,
    entry.model_context_window,
    entry.context_window_size,
    entry.max_context_window,
    entry.max_input_tokens,
    entry.contextLimit,
  );
}

function catalogWindow(catalog, model) {
  if (!model || !catalog) return null;
  const source = object(catalog)?.models ?? catalog;
  if (Array.isArray(source)) {
    for (const item of source) {
      const entry = object(item);
      const id = entry?.id ?? entry?.slug ?? entry?.model;
      if (sameModel(id, model)) {
        const window = windowFrom(entry);
        if (window != null) return window;
      }
    }
    return null;
  }

  const entries = object(source);
  if (!entries) return null;
  if (Object.hasOwn(entries, model)) return windowFrom(entries[model]);
  const key = Object.keys(entries).find((candidate) => sameModel(candidate, model));
  return key ? windowFrom(entries[key]) : null;
}

function settingsModel(settings) {
  const root = object(settings);
  const gemini = object(root?.gemini);
  return modelId(root?.model) ?? modelId(gemini?.model);
}

function claudeSettingsWindow(settings, model) {
  const configuredModel = modelId(object(settings)?.model);
  if (!configuredModel || !/\[\s*1m\s*\]/i.test(configuredModel)) return null;
  const base = (value) => String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\[\s*1m\s*\]$/i, "")
    .split("/")
    .at(-1);
  return !model || base(configuredModel) === base(model) ? ONE_MILLION_CONTEXT_WINDOW : null;
}

function settingsWindow(settings, model) {
  const root = object(settings);
  if (!root) return null;
  const gemini = object(root.gemini);
  const configuredModel = settingsModel(root);
  if (configuredModel && model && !sameModel(configuredModel, model)) return null;
  return windowFrom(gemini) ?? windowFrom(root);
}

function modelNameWindow(provider, model) {
  if (!model) return null;
  if (/(?:\[\s*1m\s*\]|\b1m\b)/i.test(model)) return ONE_MILLION_CONTEXT_WINDOW;
  if (provider === "claude") return DEFAULT_CONTEXT_WINDOW;
  if (provider === "antigravity") {
    if (/^gemini(?:[-_/ ]|$)/i.test(model)) {
      return ONE_MILLION_CONTEXT_WINDOW;
    }
    return DEFAULT_CONTEXT_WINDOW;
  }
  return null;
}

/** Resolve context-window metadata using only caller-supplied settings/catalogs. */
export function getProviderModelMetadata(provider, model, options = {}) {
  const normalizedProvider = String(provider ?? "").toLowerCase();
  const claudeSettingsModel = normalizedProvider === "claude"
    ? modelId(object(options.claudeSettings)?.model)
    : null;
  const settingsModelId = normalizedProvider === "antigravity"
    ? settingsModel(options.antigravitySettings)
    : null;
  const resolvedModel = modelId(model) ?? claudeSettingsModel ?? settingsModelId;
  if (!resolvedModel) return { model: null, contextWindow: null };

  let contextWindow = catalogWindow(options.modelCatalog, resolvedModel);
  if (contextWindow == null && normalizedProvider === "codex") {
    contextWindow = catalogWindow(object(options.codexModelsCache)?.models, resolvedModel);
  }
  if (contextWindow == null && normalizedProvider === "antigravity") {
    contextWindow = settingsWindow(options.antigravitySettings, resolvedModel);
  }
  if (contextWindow == null && normalizedProvider === "claude") {
    contextWindow = claudeSettingsWindow(options.claudeSettings, modelId(model));
  }
  if (contextWindow == null) contextWindow = modelNameWindow(normalizedProvider, resolvedModel);
  return { model: resolvedModel, contextWindow };
}

function reading(provider, tokens, model, contextWindow, options = {}, contextWindowExplicit = false) {
  const metadata = getProviderModelMetadata(provider, model, options);
  return {
    tokens,
    model: metadata.model,
    contextWindow: firstNumber(contextWindow, metadata.contextWindow),
    ...(contextWindowExplicit ? { contextWindowExplicit: true } : {}),
  };
}

function parseJsonLine(line) {
  if (object(line)) return line;
  if (typeof line !== "string") return null;
  try {
    return object(JSON.parse(line));
  } catch {
    return null;
  }
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n");
}

function parseShownTokens(value) {
  const match = String(value ?? "").replaceAll(",", "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!match) return null;
  const scale = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1000 : 1;
  return Math.round(Number(match[1]) * scale);
}

function modelFromContextOutput(text) {
  const match = text.match(/^\s*\*{0,2}Model:\*{0,2}\s*([\w./\-[\]]+)/im);
  return modelId(match?.[1]);
}

/** Parse one of Claude Code's compact `/context` summaries. */
export function parseClaudeContextOutput(output, options = {}) {
  if (typeof output !== "string" || !output.trim()) return null;
  const lines = output.split(/\r?\n/);
  const labeled = /^\s*\*{0,2}Tokens:\*{0,2}\s*(\d[\d,.]*(?:\s*[km])?)\s*\/\s*(\d[\d,.]*(?:\s*[km])?)(?:\s*\((\d+(?:\.\d+)?)\s*%\))?\s*$/i;
  const compact = /^\s*[⛁⛀⛶\s]*(?<model>[a-z0-9][a-z0-9._:/\[\]-]{1,79})\s*[·•]\s*(?<used>\d[\d,.]*(?:\s*[km])?)\s*\/\s*(?<window>\d[\d,.]*(?:\s*[km])?)\s*tokens?\s*(?:\((?<percent>\d+(?:\.\d+)?)\s*%\))?\s*$/i;

  for (const line of lines) {
    let tokens;
    let contextWindow;
    let model;
    const labeledMatch = line.match(labeled);
    if (labeledMatch) {
      tokens = parseShownTokens(labeledMatch[1]);
      contextWindow = parseShownTokens(labeledMatch[2]);
      model = modelFromContextOutput(output);
    } else {
      const compactMatch = line.match(compact);
      if (!compactMatch) continue;
      tokens = parseShownTokens(compactMatch.groups.used);
      contextWindow = parseShownTokens(compactMatch.groups.window);
      model = compactMatch.groups.model;
    }
    if (tokens == null || contextWindow == null || contextWindow === 0) continue;
    return reading("claude", tokens, model, contextWindow, options, true);
  }
  return null;
}

function parseClaudeLine(entry, options) {
  if (entry.isSidechain === true) return null;

  const message = object(entry.message);
  if (entry.type === "assistant") {
    if (message?.isSidechain === true) return null;
    const usage = object(message?.usage);
    if (!usage) return null;
    const inputTokens = number(usage.input_tokens);
    const cacheReadTokens = number(usage.cache_read_input_tokens);
    const cacheCreationTokens = number(usage.cache_creation_input_tokens);
    if (inputTokens == null && cacheReadTokens == null && cacheCreationTokens == null) return null;
    const tokens = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
    const result = reading("claude", tokens, modelId(message.model), null, options);
    if (tokens > DEFAULT_CONTEXT_WINDOW && result.contextWindow <= DEFAULT_CONTEXT_WINDOW) {
      result.contextWindow = ONE_MILLION_CONTEXT_WINDOW;
    }
    return result;
  }

  const isLocalCommand = entry.type === "system" && entry.subtype === "local_command";
  const wrappedUserOutput = entry.type === "user" && contentText(message?.content).includes("<local-command-stdout>");
  if (!isLocalCommand && !wrappedUserOutput) return null;

  let output = isLocalCommand ? contentText(entry.content) : contentText(message?.content);
  output = output.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/)?.[1] ?? output;
  return parseClaudeContextOutput(output, options);
}

function parseCodexLine(entry, options) {
  if (entry.type !== "event_msg" && entry.type !== "turn_context") return null;
  const payload = object(entry.payload);
  if (!payload) return null;

  if (entry.type === "turn_context" || payload.type === "turn_context") {
    const window = firstNumber(payload.model_context_window, payload.context_window);
    const result = reading("codex", null, modelId(payload.model), window, options, window != null);
    return result.model || result.contextWindow != null ? result : null;
  }
  if (entry.type !== "event_msg" || payload.type !== "token_count") return null;

  const info = object(payload.info);
  const usage = object(info?.last_token_usage);
  if (!usage) return null;
  const inputTokens = number(usage.input_tokens);
  const totalTokens = number(usage.total_tokens);
  const tokens = firstNumber(totalTokens, inputTokens);
  if (tokens == null) return null;
  const window = number(info?.model_context_window);
  return reading("codex", tokens, modelId(payload.model), window, options, window != null);
}

function parseAntigravityLine(entry, options) {
  if (entry.type !== "PLANNER_RESPONSE") return null;
  const inputTokens = number(entry.input_tokens);
  const cacheReadTokens = number(entry.cache_read_tokens);
  if (inputTokens == null && cacheReadTokens == null) return null;
  const tokens = (inputTokens ?? 0) + (cacheReadTokens ?? 0);
  const result = reading("antigravity", tokens, modelId(entry.model), null, options);
  if (tokens > DEFAULT_CONTEXT_WINDOW && result.contextWindow <= DEFAULT_CONTEXT_WINDOW) {
    result.contextWindow = ONE_MILLION_CONTEXT_WINDOW;
  }
  return result;
}

/** Parse one complete transcript JSONL line into the reader's compact state. */
export function parseTranscriptLine(provider, line, options = {}) {
  const entry = parseJsonLine(line);
  if (!entry) return null;
  const kind = String(provider ?? "").toLowerCase();
  if (kind === "claude") return parseClaudeLine(entry, options);
  if (kind === "codex") return parseCodexLine(entry, options);
  if (kind === "antigravity") return parseAntigravityLine(entry, options);
  return null;
}
