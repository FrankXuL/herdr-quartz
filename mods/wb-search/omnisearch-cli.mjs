import path from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = "usage: omnisearch-cli.mjs live [--query q] [--exclude addr] | live --provider p [--session-id id] [--ref ref] | sessions [--query q] [--cwd dir] [--provider id] [--limit n] | preview --provider p --ref ref";

function parseOptions(args, allowed) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const name = flag.startsWith("--") ? flag.slice(2) : "";
    if (!allowed.has(name)) throw new Error(USAGE);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    i += 1;
    if (name === "limit") {
      const limit = Number(value);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
      options.limit = limit;
    } else {
      options[name] = value;
    }
  }
  return options;
}

async function main(argv) {
  const [command, ...args] = argv;
  let result;
  if (command === "live") {
    const options = parseOptions(args, new Set(["query", "exclude", "provider", "session-id", "ref"]));
    const exact = options.provider !== undefined || options["session-id"] !== undefined || options.ref !== undefined;
    if (exact) {
      if (options.query !== undefined || options.exclude !== undefined || !options.provider || (!options["session-id"] && !options.ref)) {
        throw new Error(USAGE);
      }
      const { findLiveExact } = await import("./live.mjs");
      result = await findLiveExact({
        provider: options.provider,
        sessionId: options["session-id"],
        sessionRef: options.ref,
      });
    } else {
      const { searchLive } = await import("./live.mjs");
      result = await searchLive(options);
    }
  } else if (command === "sessions") {
    const options = parseOptions(args, new Set(["query", "cwd", "provider", "limit"]));
    const { searchSessions } = await import("./indexer.mjs");
    result = await searchSessions(options);
  } else if (command === "preview") {
    const options = parseOptions(args, new Set(["provider", "ref"]));
    if (!options.provider || !options.ref) throw new Error(USAGE);
    const { previewSession } = await import("./indexer.mjs");
    result = await previewSession(options);
  } else {
    throw new Error(USAGE);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`omnisearch-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
