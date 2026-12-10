import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AcpAdapter } from "./acp-adapter.js";

function defaultAppHome() {
  return process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
}

export function appHomeFromArgs(argv = process.argv.slice(2)) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") break;
    if (arg.startsWith("--app-home=")) return arg.slice("--app-home=".length);
    if (arg === "--app-home" && typeof argv[index + 1] === "string" && argv[index + 1] !== "--") return argv[index + 1];
  }
  return undefined;
}

function registryModuleUrl(appHome) {
  const sourceModule = fileURLToPath(new URL("../../providers/registry.mjs", import.meta.url));
  if (existsSync(sourceModule)) return pathToFileURL(sourceModule);

  const installedModule = join(appHome ?? defaultAppHome(), "data", "quartz", "providers", "registry.mjs");
  if (existsSync(installedModule)) return pathToFileURL(installedModule);
  throw new Error(`Cannot find the shared provider registry at ${sourceModule} or ${installedModule}`);
}

function commandName(executable) {
  return basename(executable).replace(/\.(exe|cmd)$/i, "");
}

function spawnCommand(requested, matchName, executable) {
  return requested == null || requested === matchName ? executable : requested;
}

function readJsonObject(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function hasSettingsCommand(settings, providerId) {
  const command = settings[providerId]?.command;
  return typeof command === "string" && Boolean(command);
}

/** Load registry metadata and create native or external ACP host factories. */
export async function loadProviderFactories({ appHome, nativeHooks = {} } = {}) {
  const registryUrl = registryModuleUrl(appHome);
  const { effectiveProviderCommand, loadProviderRegistry } = await import(registryUrl.href);
  const providers = loadProviderRegistry(appHome === undefined ? {} : { appHome });
  const configHome = appHome ?? defaultAppHome();
  const installedConfig = readJsonObject(join(configHome, "mods", "chat", "config.json"));
  const settings = readJsonObject(join(configHome, "data", "herdr-chat", "settings.json"));
  const providerDocument = readJsonObject(join(configHome, "data", "quartz", "providers.json"));
  const userProviders = new Map((Array.isArray(providerDocument.providers) ? providerDocument.providers : [])
    .filter((provider) => provider && typeof provider === "object" && !Array.isArray(provider) && typeof provider.id === "string")
    .map((provider) => [provider.id, provider]));
  const factories = {};
  for (const provider of providers) {
    const executable = effectiveProviderCommand(provider);
    const command = commandName(executable);
    const installedCommand = typeof installedConfig[provider.id] === "string" && installedConfig[provider.id]
      ? installedConfig[provider.id]
      : null;
    const settingsCommand = hasSettingsCommand(settings, provider.id);
    const userProvider = userProviders.get(provider.id);
    const hasUserExecutableOverride = Boolean(userProvider && Object.hasOwn(userProvider, "command"))
      || typeof provider.commandEnv === "string" && Boolean(process.env[provider.commandEnv]?.trim());
    const createCommand = (requested) => {
      if (!settingsCommand && hasUserExecutableOverride && installedCommand
        && requested === installedCommand && executable !== installedCommand) return executable;
      return spawnCommand(requested, command, executable);
    };
    const hook = nativeHooks[provider.id];

    if (hook) {
      factories[provider.id] = {
        ...provider,
        command,
        executable,
        create: (opts = {}) => {
          const adapter = hook.create({ ...opts, command: createCommand(opts.command) });
          adapter.id = provider.id;
          adapter.name = provider.label;
          return adapter;
        },
        tuiSession: hook.tuiSession,
      };
      continue;
    }

    if (provider.transport !== "acp") continue;
    const tuiSession = (query) => {
      if (typeof query?.label === "string" && query.label) return { session: query.label };
      throw new Error(`The ${provider.label} terminal does not report an ACP session reference.`);
    };
    factories[provider.id] = {
      ...provider,
      command,
      executable,
      create: (opts = {}) => new AcpAdapter({
        ...provider,
        ...opts,
        id: provider.id,
        name: provider.label,
        command: createCommand(opts.command),
      }),
      tuiSession,
    };
  }
  return factories;
}
