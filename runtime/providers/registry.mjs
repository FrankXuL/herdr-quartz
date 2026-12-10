#!/usr/bin/env node
/**
 * Shared provider registry and app-local CLI.
 *
 * User overrides live in <appHome>/data/quartz/providers.json as
 * { providers: [...] }. Builtins are next to this module; `providers` prints
 * the merged records plus executable availability for sandbox mods.
 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY_FILENAME = "providers.json";
const BUILTIN_FILENAME = "builtin.json";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROVIDER_ID = /^[a-z][a-z0-9_-]*$/;
const ICON_ID = /^[a-z][a-z0-9_-]*$/;
const TRANSPORTS = new Set(["acp", "pi-rpc", "codex", "claude"]);
const PROVIDER_FIELDS = new Set([
  "id", "label", "icon", "tint", "shortcutLetter", "command", "commandEnv",
  "transport", "acpArgs", "herdrApp", "history", "tuiResumeArgs",
]);

export function defaultAppHome(env = process.env) {
  return env.HERDR_APP_HOME || path.join(homedir(), ".config", "herdr-app");
}

function stringField(value, name, { nonempty = true } = {}) {
  if (typeof value !== "string" || (nonempty && !value.trim())) {
    throw new TypeError(`${name} must be ${nonempty ? "a non-empty " : "a "}string`);
  }
  if (value.includes("\0")) throw new TypeError(`${name} cannot contain a NUL byte`);
  return value;
}

function stringArray(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.includes("\0"))) {
    throw new TypeError(`${name} must be an array of strings`);
  }
  return [...value];
}

function normalizeProvider(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!PROVIDER_FIELDS.has(key)) throw new TypeError(`${name}.${key} is not a supported provider field`);
  }
  const id = stringField(value.id, `${name}.id`);
  if (!PROVIDER_ID.test(id)) throw new TypeError(`${name}.id must use lowercase letters, digits, _ or -`);
  const transport = stringField(value.transport, `${name}.transport`);
  if (!TRANSPORTS.has(transport)) throw new TypeError(`${name}.transport must be one of ${[...TRANSPORTS].join(", ")}`);
  const provider = {
    id,
    label: stringField(value.label, `${name}.label`),
    command: stringField(value.command, `${name}.command`),
    transport,
    acpArgs: value.acpArgs === undefined || value.acpArgs === null ? [] : stringArray(value.acpArgs, `${name}.acpArgs`),
  };

  if (value.icon !== undefined && value.icon !== null) {
    const icon = stringField(value.icon, `${name}.icon`);
    if (!ICON_ID.test(icon)) throw new TypeError(`${name}.icon must be an asset id`);
    provider.icon = icon;
  }
  if (value.tint !== undefined) {
    if (typeof value.tint !== "boolean") throw new TypeError(`${name}.tint must be a boolean`);
    provider.tint = value.tint;
  }
  if (value.shortcutLetter !== undefined && value.shortcutLetter !== null) {
    const shortcutLetter = stringField(value.shortcutLetter, `${name}.shortcutLetter`);
    if (!/^[a-z]$/.test(shortcutLetter)) throw new TypeError(`${name}.shortcutLetter must be one lowercase letter`);
    provider.shortcutLetter = shortcutLetter;
  }

  if (value.commandEnv !== undefined && value.commandEnv !== null) {
    const commandEnv = stringField(value.commandEnv, `${name}.commandEnv`);
    if (!ENV_NAME.test(commandEnv)) throw new TypeError(`${name}.commandEnv must be an environment variable name`);
    provider.commandEnv = commandEnv;
  }

  if (value.herdrApp !== undefined && value.herdrApp !== null) {
    provider.herdrApp = stringField(value.herdrApp, `${name}.herdrApp`);
  }

  if (value.history !== undefined && value.history !== null) {
    const history = value.history;
    if (!history || typeof history !== "object" || Array.isArray(history)) {
      throw new TypeError(`${name}.history must be an object`);
    }
    provider.history = {
      driver: stringField(history.driver, `${name}.history.driver`),
      rootDir: stringField(history.rootDir, `${name}.history.rootDir`, { nonempty: false }),
      envRoot: stringField(history.envRoot, `${name}.history.envRoot`, { nonempty: false }),
    };
    if (history.alternateRootDirs !== undefined) {
      provider.history.alternateRootDirs = stringArray(history.alternateRootDirs, `${name}.history.alternateRootDirs`);
    }
  }

  if (value.tuiResumeArgs !== undefined && value.tuiResumeArgs !== null) {
    provider.tuiResumeArgs = stringArray(value.tuiResumeArgs, `${name}.tuiResumeArgs`);
  }
  return provider;
}

function parseProviderList(value, source) {
  if (!Array.isArray(value)) throw new TypeError(`${source} must contain an array of providers`);
  const seen = new Set();
  return value.map((entry, index) => {
    const provider = normalizeProvider(entry, `${source}.providers[${index}]`);
    if (seen.has(provider.id)) throw new TypeError(`${source} contains duplicate provider id ${provider.id}`);
    seen.add(provider.id);
    return provider;
  });
}

export function mergeProviderRegistry(builtins, customProviders = []) {
  const base = parseProviderList(builtins, "builtin registry");
  if (!Array.isArray(customProviders)) throw new TypeError("custom registry must be an array of providers");
  const merged = [...base];
  const indexById = new Map(merged.map((provider, index) => [provider.id, index]));
  const seenCustom = new Set();
  for (let i = 0; i < customProviders.length; i += 1) {
    const patch = customProviders[i];
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError(`custom registry.providers[${i}] must be an object`);
    }
    for (const key of Object.keys(patch)) {
      if (!PROVIDER_FIELDS.has(key)) throw new TypeError(`custom registry.providers[${i}].${key} is not a supported provider field`);
    }
    const id = stringField(patch.id, `custom registry.providers[${i}].id`);
    if (!PROVIDER_ID.test(id)) throw new TypeError(`custom registry.providers[${i}].id must use lowercase letters, digits, _ or -`);
    if (seenCustom.has(id)) throw new TypeError(`custom registry contains duplicate provider id ${id}`);
    seenCustom.add(id);
    const index = indexById.get(id);
    const value = index === undefined ? patch : { ...merged[index], ...patch };
    const provider = normalizeProvider(value, `custom registry.providers[${i}]`);
    if (index === undefined) {
      indexById.set(provider.id, merged.length);
      merged.push(provider);
    } else {
      merged[index] = provider;
    }
  }
  return merged;
}

function readJson(file, { optional = false } = {}) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (optional && error?.code === "ENOENT") return null;
    if (error instanceof SyntaxError) throw new Error(`${file} contains invalid JSON: ${error.message}`, { cause: error });
    throw error;
  }
}

function customProviders(file) {
  const document = readJson(file, { optional: true });
  if (document === null) return [];
  if (!document || typeof document !== "object" || Array.isArray(document) || !Array.isArray(document.providers)) {
    throw new TypeError(`${file} must be an object with a providers array`);
  }
  return document.providers;
}

export function loadProviderRegistry({ appHome = defaultAppHome() } = {}) {
  const root = path.resolve(String(appHome));
  const builtins = readJson(new URL(`./${BUILTIN_FILENAME}`, import.meta.url));
  return mergeProviderRegistry(builtins, customProviders(path.join(root, "data", "quartz", REGISTRY_FILENAME)));
}

export function getProvider(id, options = {}) {
  return loadProviderRegistry(options).find((provider) => provider.id === id) ?? null;
}

function isExecutable(file, platform) {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform === "win32") return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function effectiveProviderCommand(provider, env = process.env) {
  const override = typeof provider?.commandEnv === "string" ? env[provider.commandEnv] : null;
  return stringField(typeof override === "string" && override.trim() ? override : provider?.command, "provider.command");
}

export function resolveProviderCommand(provider, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const command = effectiveProviderCommand(provider, env);
  const searchEnv = env;
  const pathValue = searchEnv.PATH ?? "";
  const commandHasPath = command.includes("/") || (platform === "win32" && command.includes("\\"));
  const ext = platform === "win32" ? path.win32.extname(command) : path.posix.extname(command);
  const extensions = platform !== "win32" || ext ? [""] : String(searchEnv.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const candidates = [];

  if (commandHasPath) {
    const absolute = path.isAbsolute(command) || (platform === "win32" && path.win32.isAbsolute(command));
    const target = absolute ? command : path.resolve(cwd, command);
    for (const extension of extensions) candidates.push(`${target}${extension}`);
  } else {
    for (const directory of pathValue.split(platform === "win32" ? ";" : path.delimiter).filter(Boolean)) {
      for (const extension of extensions) candidates.push(path.join(directory, `${command}${extension}`));
    }
  }

  for (const candidate of candidates) {
    if (isExecutable(candidate, platform)) return path.resolve(candidate);
  }
  return null;
}

function providerStatus(provider, { appHome, ...options } = {}) {
  const resolvedCommand = resolveProviderCommand(provider, options);
  const iconPath = provider.icon && path.join(String(appHome), "mods", "chat", "icons", "providers", `${provider.icon}.svg`);
  let icon = provider.icon ?? null;
  try {
    if (iconPath && !statSync(iconPath).isFile()) icon = null;
  } catch {
    icon = null;
  }
  return { ...provider, icon, installed: Boolean(resolvedCommand), resolvedCommand };
}

export function providerStatuses({ appHome = defaultAppHome(), ...options } = {}) {
  const root = path.resolve(String(appHome));
  return loadProviderRegistry({ appHome: root }).map((provider) => providerStatus(provider, { appHome: root, ...options }));
}

function cli(args) {
  if (args[0] !== "providers") throw new Error("usage: registry.mjs providers [--app-home <path>]");
  let appHome = defaultAppHome();
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] !== "--app-home" || !args[i + 1]) throw new Error("usage: registry.mjs providers [--app-home <path>]");
    appHome = args[++i];
  }
  appHome = path.resolve(String(appHome));
  const providers = providerStatuses({ appHome });
  process.stdout.write(`${JSON.stringify(providers)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`provider registry: ${error.message}\n`);
    process.exitCode = 1;
  }
}
