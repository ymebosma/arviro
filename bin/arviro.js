#!/usr/bin/env node
// Command line entry point: run the MCP server, build the index, or try a search by hand.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createArviro } from "../src/arviro.js";
import { ConfigError, loadConfig, userBinDir } from "../src/config.js";
import { createEmbedder } from "../src/embeddings.js";
import { evalSettings, formatPlaces, formatPlacesSummary, formatReplay, formatRow, formatSettings, formatSummary, loadEvalQuestions, loadSavedRows, MAX_RUNS, measurePlaces, replayPlaces, runEval, saveEval, savePlaces, summarizePlaces } from "../src/eval.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { buildIndex } from "../src/indexer.js";
import { createLibrary, formatLibraryRows, formatUpdate, formatVerify } from "../src/library.js";
import { createMcpServer } from "../src/mcp.js";
import { checkModels, formatModels } from "../src/models.js";
import { installService, openInBrowser, serviceStatus, stableNodePath, uninstallService } from "../src/service.js";
import { adviceFor, checkEnvironment, hasModel, HELPER_TOOLS, isEmbeddingModel, ollamaModels, pullModel, recommendChatModel } from "../src/setup.js";
import { ServiceError, UserInputError } from "../src/text.js";
import { installKiwixTools } from "../src/tools.js";
import { installSearxng, searxngInstalled } from "../src/searxng.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const FLAGS = new Set(["public", "full", "force", "no-index", "no-open", "help", "version", "web", "places"]);
const USAGE = `Arviro ${VERSION}: search and read your offline library through MCP.

Usage: arviro <command> [options]

  serve [--no-open]          run the MCP server over HTTP (for Open WebUI and other clients); on a first start the admin page opens in your browser
  stdio [--public]           run the MCP server over stdio (for clients that start it themselves)
  index [--full]             update the search index (--full rebuilds it from scratch)
  search <source> <query>    try a search   [--prefix <folder or document>] [--limit <n>] [--public]
  read <source> <path> [offset] [limit]     read a search result further
  status                     show sources and index contents
  doctor                     check the installation
  setup                      install what Arviro can install itself (kiwix-tools, the embedding model) and say what is left
  service install            start Arviro at login and keep it running; run the library update weekly   [--no-open]
  service uninstall          undo that
  service status             show whether the service is installed
  eval <questions.json>      ask a list of questions to chat models and measure the answers  [--model a,b] [--runs <n>] [--web] [--save <folder>]
                             --places: without a model, where the passage with the answer comes in a search (questions with a "place");
                             with --replay <answers.jsonl,...> also for the searches of saved answers
  library status             show the ZIM files and map extracts in the library and how old they are
  library check [name...]    ask the download servers whether newer editions exist, and Ollama's library
                             whether it has newer versions of the models in Ollama
  library update [name...]   download new or newer editions, check their checksums and update the index
                             [--force: download again] [--no-index: skip the index run]
  library verify [name...]   check the checksums of the files in the library

Options:
  --config <file>            configuration file (default: $ARVIRO_CONFIG or ~/.config/arviro/config.json)
  --public                   only public sources
`;

// Everything except protocol traffic and command output goes to stderr.
const log = (message) => process.stderr.write(`[arviro] ${message}\n`);

function parseArguments(argv) {
  const options = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) { positional.push(argument); continue; }
    const key = argument.slice(2);
    if (FLAGS.has(key)) options[key] = true;
    else if (index + 1 < argv.length) options[key] = argv[index += 1];
    else throw new UserInputError(`Option --${key} needs a value.`);
  }
  return { options, positional };
}

function print(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`);
}

function closeOnExit(arviro, extra = async () => {}) {
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await extra().catch(() => {});
    arviro.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => arviro.kiwix.stop());
  return shutdown;
}

async function serve(config, options = {}) {
  const arviro = createArviro(config, { log });
  const guard = createGuard(config.guard);
  const server = await startHttpServer(arviro, { guard, version: VERSION, log });
  // The admin page can replace the application after a configuration change, so always close the current one.
  closeOnExit({ close: () => server.current().close(), kiwix: { stop: () => server.current().kiwix.stop() } }, () => server.close());
  // The admin page is for this computer: on a server that listens on every address, its address is the computer's own.
  const local = ["0.0.0.0", "::"].includes(config.server.host) ? `http://127.0.0.1:${server.port}` : server.url;
  log(`listening on ${server.url}  (all sources: /mcp, public sources: /public/mcp${config.server.chatPage ? ", chat page: /chat/" : ""}${config.server.admin ? `, admin page: ${local}/admin/` : ""})`);
  if (config.missing) {
    log(`no configuration file at ${config.configPath} yet; open ${local}/admin/ to add sources`);
    // A first start: the admin page is where everything begins, so open it.
    if (config.server.admin && !options["no-open"]) openInBrowser(`${local}/admin/`);
  }
  if (!config.server.authToken && arviro.sources("all").some((source) => source.private)) {
    log("note: private sources are served on /mcp without a token, so every program on this computer can read them; set server.authToken to prevent that");
  }
  if (config.kiwix.books.length) arviro.kiwix.ensure().catch((error) => log(`kiwix: ${error.message}`));
  // Arviro's own web search service starts with the server, so that the first question with the web does not wait for it.
  if (arviro.searxng?.installed()) arviro.searxng.ensure().catch((error) => log(`web search: ${error.message}`));
  else if (arviro.searxng) log("note: web.search is on, but the web search service is not installed yet; install it on the admin page (Environment) or with `arviro setup`");
}

async function stdio(config, options) {
  const arviro = createArviro(config, { log });
  const server = createMcpServer(arviro, { scope: options.public ? "public" : "all", guard: createGuard(config.guard), version: VERSION, log });
  const transport = new StdioServerTransport();
  const shutdown = closeOnExit(arviro);
  // The client ends the session by closing our input; without this the process (and kiwix-serve) would linger.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  transport.onclose = shutdown;
  await server.connect(transport);
}

async function doctor(config) {
  const arviro = createArviro(config, { log });
  let checks;
  try { checks = await checkEnvironment(config, arviro.status()); } finally { arviro.close(); }
  for (const check of checks) {
    print(`${check.ok ? "ok     " : "PROBLEM"}  ${check.label}${check.detail ? `: ${check.detail}` : ""}`);
    if (!check.ok && check.advice) print(`         ${check.advice.text}${check.advice.command ? `  ${check.advice.command}` : ""}${check.advice.url ? `  ${check.advice.url}` : ""}`);
  }
  const problems = checks.filter((check) => !check.ok).length;
  print(problems ? `\n${problems} problem(s) found.` : "\nEverything looks fine.");
  return problems ? 1 : 0;
}

/**
 * `arviro setup`: install what needs no package manager (kiwix-tools in the user's bin folder, the embedding
 * model through Ollama) and print the install command for the rest. Returns the exit code.
 */
async function setup(config) {
  let problems = 0;
  const problem = (label, text) => { problems += 1; print(`PROBLEM  ${label}: ${text}`); };
  const adviceText = (advice) => `${advice.text}${advice.command ? `  ${advice.command}` : ""}${advice.url ? `  ${advice.url}` : ""}`;

  if (config.tools.kiwixServe) print(`ok       kiwix-serve: ${config.tools.kiwixServe}`);
  else {
    try {
      const result = await installKiwixTools({ binDir: userBinDir(), log });
      print(`ok       kiwix-serve ${result.version}: ${result.file}`);
    } catch (error) {
      problem("kiwix-serve", `${error.message}  Run \`arviro setup\` again later, or download it yourself: ${adviceFor("kiwix-serve").url}`);
    }
  }
  // The web search service, for an owner who has switched the web on and has no service of his own.
  if (config.web.managed) {
    try {
      const result = await installSearxng({ dir: config.web.dir, log });
      print(`ok       web search service: SearXNG ${result.commit.slice(0, 7)} with Python ${result.python}`);
    } catch (error) {
      problem("web search service", error.message);
    }
  }
  for (const tool of HELPER_TOOLS) {
    if (tool.id === "kiwix-serve") continue;
    if (config.tools[tool.configKey]) print(`ok       ${tool.id}: ${config.tools[tool.configKey]}`);
    else problem(`${tool.id} (${tool.purpose})`, adviceText(adviceFor(tool.id)));
  }

  if (config.embedding.provider === "ollama") {
    const names = await ollamaModels(config.embedding.url);
    if (names === null) problem("Ollama", `not reachable at ${config.embedding.url}. ${adviceText(adviceFor("ollama"))}`);
    else if (hasModel(names, config.embedding.model)) print(`ok       embedding model: ${config.embedding.model}`);
    else {
      try {
        await pullModel(config.embedding, log);
        print(`ok       embedding model: ${config.embedding.model} (pulled)`);
      } catch (error) {
        problem("embedding model", `${config.embedding.model} could not be pulled (${error.message}).  ollama pull ${config.embedding.model}`);
      }
    }
    // A chat model is gigabytes: setup suggests one for this computer, and leaves the download to the owner.
    if (names !== null) {
      const chatModels = names.filter((name) => !isEmbeddingModel(name));
      const suggestion = recommendChatModel();
      if (config.chat.model && !hasModel(names, config.chat.model)) problem("chat model", `${config.chat.model} (chat.model) is not installed.  ollama pull ${config.chat.model}`);
      else if (config.chat.model || chatModels.length) print(`ok       chat model: ${config.chat.model || chatModels[0]}`);
      else problem("chat model", `none yet, for the Chat tab. For this computer (${suggestion.gigabytes} GB): ${suggestion.reason}.  ollama pull ${suggestion.model}`);
    }
  }

  print(problems ? `\n${problems} thing(s) to do by hand; the admin page shows them too.` : "\nEverything Arviro needs is there.");
  print(config.missing ? "Next: `arviro serve` opens the admin page, where you add folders and choose encyclopedias and maps." : "Next: `arviro doctor` for the full check, or `arviro serve`.");
  return problems ? 1 : 0;
}

/** `arviro service <install|uninstall|status>`: start at login, on this platform. Returns the exit code. */
async function service(config, rest, options) {
  const [action = "status"] = rest;
  const target = { nodePath: stableNodePath(), scriptPath: fileURLToPath(import.meta.url), configPath: config.configPath };
  let lines;
  if (action === "install") lines = await installService(target);
  else if (action === "uninstall") lines = uninstallService(target);
  else if (action === "status") lines = serviceStatus(target);
  else throw new UserInputError(`Unknown service command "${action}". Use: service install, uninstall or status.`);
  for (const line of lines) print(line);
  if (action === "install") {
    // On a server that listens on every address, the admin page is at the computer's own.
    const url = `http://${["0.0.0.0", "::"].includes(config.server.host) ? "127.0.0.1" : config.server.host}:${config.server.port}`;
    print(`admin page: ${url}/admin/`);
    // The service is starting; give it a moment before opening the page.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (config.server.admin && !options["no-open"]) openInBrowser(`${url}/admin/`);
  }
  return 0;
}

/**
 * `arviro eval <questions.json>`: the questions go to each model through the Chat tab's code; one line per question,
 * a table per model at the end, and every answer in a JSON-lines file under dataDir/evals (or --save).
 * With --runs the questions go to each model several times, and the table shows the mean and the range.
 */
async function evaluate(config, rest, options) {
  const [file] = rest;
  if (!file) throw new UserInputError("Usage: arviro eval <questions.json> [--model a,b] [--runs <n>] [--web] [--save <folder>]. examples/eval.example.json shows the format.");
  const questions = loadEvalQuestions(file);
  // --places: where the passage with the answer comes in a search, without a model.
  if (options.places || options.replay) {
    if (!questions.some((item) => item.places)) throw new UserInputError("No question has a \"place\" ({ source, path, page or line }): --places has nothing to measure.");
    const saved = options.replay ? loadSavedRows(String(options.replay).split(",").map((name) => path.resolve(name.trim())).filter(Boolean)) : null;
    const arviro = createArviro(config, { log });
    try {
      const rows = await measurePlaces(arviro, questions);
      print(rows.map(formatPlaces).join("\n"));
      const replayed = saved ? await replayPlaces(arviro, questions, saved, { measured: rows }) : null;
      if (replayed) print(`\nthe searches of the saved answers, asked again:\n${replayed.map(formatReplay).join("\n")}`);
      const summary = summarizePlaces(rows, replayed);
      print(`\n${formatPlacesSummary(summary)}`);
      print(`places: ${savePlaces(rows, replayed, summary, options.save ? path.resolve(options.save) : path.join(config.dataDir, "evals"))}`);
    } finally {
      arviro.close();
    }
    return 0;
  }
  const models = String(options.model || config.chat.model || "").split(",").map((name) => name.trim()).filter(Boolean);
  if (!models.length) throw new UserInputError("Name the model(s) to ask: --model qwen3:8b,granite4.2:8b (or set chat.model).");
  const runs = options.runs === undefined ? 1 : Number(options.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS) throw new UserInputError(`--runs is a whole number from 1 to ${MAX_RUNS}.`);
  const arviro = createArviro(config, { log });
  try {
    const results = await runEval({
      getArviro: () => arviro,
      guard: createGuard(config.guard),
      version: VERSION,
      models,
      questions,
      runs,
      web: Boolean(options.web),
      log,
      onRow: (row, index, run) => {
        if (index === 0) print(`\n${row.model}${runs > 1 ? ` (run ${run} of ${runs})` : ""}`);
        print(formatRow(row, index));
      },
    });
    print(`\n${formatSummary(results)}`);
    if (options.web && !config.web.search) print("note: --web has no effect, because web.search is off in the configuration");
    print(`settings: ${formatSettings(evalSettings(config, { web: Boolean(options.web) }))}`);
    for (const saved of saveEval(results, options.save ? path.resolve(options.save) : path.join(config.dataDir, "evals"))) print(`answers: ${saved}`);
  } finally {
    arviro.close();
  }
  return 0;
}

/** Says whether Ollama's library has a newer version of the models in Ollama. Nothing is pulled. */
async function reportModels(config) {
  const text = formatModels(await checkModels(config));
  if (text) print(`\n${text}`);
}

/** Library management: `arviro library <status|check|update|verify> [name...]`. Returns the exit code. */
async function library(config, rest, options) {
  const [action = "status", ...names] = rest;
  const manager = createLibrary(config, { log });
  if (action === "status") { print(formatLibraryRows(manager.status())); return 0; }
  if (action === "check") {
    const rows = await manager.check(names);
    print(formatLibraryRows(rows));
    if (!names.length) await reportModels(config);
    return rows.some((row) => row.verdict === "error") ? 1 : 0;
  }
  if (action === "verify") {
    const rows = await manager.verify(names);
    print(formatVerify(rows));
    return rows.some((row) => row.status === "mismatch") ? 1 : 0;
  }
  if (action === "update") {
    const summary = await manager.update(names, { force: Boolean(options.force) });
    print(formatUpdate(summary));
    if (summary.downloaded && config.library.indexAfterUpdate && !options["no-index"]) {
      log("updating the search index");
      print(await buildIndex(config, createEmbedder(config.embedding), { log }));
      if (summary.items.some((row) => row.action === "downloaded" && row.kind === "zim")) log("note: restart `arviro serve` so that it serves the new ZIM edition");
    }
    if (!names.length) await reportModels(config);
    return summary.failed ? 1 : 0;
  }
  throw new UserInputError(`Unknown library command "${action}". Use: library status, check, update or verify.`);
}

async function main() {
  const { options, positional } = parseArguments(process.argv.slice(2));
  const [command, ...rest] = positional;
  if (options.version) return print(VERSION);
  if (!command || options.help || command === "help") return print(USAGE);

  // The server starts without a configuration file, so that the admin page can create one.
  const config = loadConfig(options.config, { allowMissing: ["serve", "setup", "service"].includes(command) });
  const scope = options.public ? "public" : "all";
  if (command === "serve") return serve(config, options);
  if (command === "stdio") return stdio(config, options);
  if (command === "doctor") { process.exitCode = await doctor(config); return; }
  if (command === "setup") { process.exitCode = await setup(config); return; }
  if (command === "service") { process.exitCode = await service(config, rest, options); return; }
  if (command === "library") { process.exitCode = await library(config, rest, options); return; }
  if (command === "eval") { process.exitCode = await evaluate(config, rest, options); return; }
  if (command === "index") {
    const summary = await buildIndex(config, createEmbedder(config.embedding), { log, full: Boolean(options.full) });
    return print(summary);
  }

  const arviro = createArviro(config, { log });
  try {
    if (command === "status") print(arviro.status());
    else if (command === "search") {
      const [source, ...words] = rest;
      if (!source || !words.length) throw new UserInputError("Usage: arviro search <source> <query> [--prefix <folder or document>] [--limit <n>]");
      print(await arviro.search({ source, query: words.join(" "), pathPrefix: options.prefix || "", limit: options.limit }, scope));
    } else if (command === "read") {
      const [source, path, offset, limit] = rest;
      if (!source || !path) throw new UserInputError("Usage: arviro read <source> <path> [offset] [limit]");
      print((await arviro.read({ source, path, offset, limit }, scope)).text);
    } else {
      throw new UserInputError(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } finally {
    arviro.close();
  }
}

main().catch((error) => {
  const expected = error instanceof ConfigError || error instanceof UserInputError || error instanceof ServiceError;
  process.stderr.write(`${expected ? error.message : error.stack || error}\n`);
  process.exit(error instanceof ServiceError ? 1 : expected ? 2 : 1);
});
