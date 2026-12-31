import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createArviro } from "../src/arviro.js";
import { listFolders } from "../src/admin.js";
import { CURATED, CURATED_LANGUAGES, curatedFor, parseCatalogueFeed, parseGeofabrikIndex, regionIdFor } from "../src/catalogue.js";
import { checkCitations, createLedger, fillAssistantName, outsideCode } from "../src/chat.js";
import { loadConfig, normalizeConfig } from "../src/config.js";
import { addFileDownload, addMapDownload, addZimDownload, homeRelative, readRawConfig, removeDownload, setDocumentSource, writeRawConfig } from "../src/configfile.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { adviceFor, checkEnvironment, hasModel, isEmbeddingModel, recommendChatModel } from "../src/setup.js";
import { makeFixture, startFakeDownloads, startFakeKiwixTools, WIKIPEDIA_BOOK, takeDateNote, TINY_PNG } from "./helpers.js";

const fixture = makeFixture();
const remote = startFakeDownloads();
const kiwixTools = startFakeKiwixTools();
const configPath = path.join(fixture.root, "admin-config.json");
let server;
let ollama;
// What a model that makes something writes: a page with a label inside its code that looks like a sources line.
const PAGE = `\`\`\`html
<!DOCTYPE html>
<html><body><h1>Cooling a burn</h1><p>Cool the burn under lukewarm running water for ten minutes.</p>
<p>Take off rings and watches, cover the burn loosely with a clean cloth and keep the person warm.</p>
<script>
const steps = [
  { text: "Hold the burn under the tap.",
source: "Imaginary Guide, page 3" },
];
</script></body></html>
\`\`\`

Based on manuals/first-aid.md. The passage does not say how warm the water should be in degrees.`;

/**
 * A stand-in for Ollama: /api/tags lists the models, /api/pull streams progress and then adds the model,
 * and /api/chat answers a user message with a search_library call and a tool result with a sentence.
 */
function startFakeOllama() {
  const models = ["chatty:latest"];
  const chats = [];
  const garbled = {};
  const unloads = [];
  const node = http.createServer((req, res) => {
    if (req.url === "/api/tags") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ models: models.map((name) => ({ name })) })); }
    // What a model can do: a "blind" model cannot see pictures.
    if (req.url === "/api/show") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const { model } = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ capabilities: String(model).startsWith("blind") ? ["completion", "tools"] : ["completion", "tools", "vision"] }));
      });
      return;
    }
    if (req.url === "/api/chat") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const request = takeDateNote(JSON.parse(body));
        chats.push(request);
        if (request.model === "no-tools") { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "registry.ollama.ai/library/no-tools does not support tools" })); }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const last = request.messages.at(-1);
        const line = (message, done = false) => res.write(`${JSON.stringify({ model: request.model, message, done })}\n`);
        const finish = () => { line({ role: "assistant", content: "" }, true); res.end(); };
        const search = (query) => { line({ role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: { source: "library", query } } }] }); finish(); };
        const fromArviro = String(last.content || "").startsWith("(Note from Arviro");
        const noteIs = (start) => last.role === "user" && String(last.content).startsWith(`(Note from Arviro, not the user: ${start}`);
        // The round that sorts the request (chat.write): the "maker" models say that something is to be made; "unsorted" fails.
        if (noteIs("do not answer yet")) {
          if (request.model === "unsorted") { res.write(`${JSON.stringify({ error: "the runner stopped" })}\n`); return res.end(); }
          line({ role: "assistant", content: request.model.startsWith("maker") ? "MAKE" : "ASK" });
          return finish();
        }
        // "maker" looks one thing up, says it is ready and writes a page in the write round. "maker-eager" writes the
        // page in a gather round; "maker-searcher" never stops searching; "maker-thinker" thinks on and on in the
        // write round while it may think; "maker-silent" gives nothing there while it may think; "maker-long" runs out of room;
        // "maker-none" writes that the library does not have it, and finds it when asked to check.
        if (request.model.startsWith("maker")) {
          const question = request.messages.find((message) => message.role === "user").content;
          const looked = request.messages.some((message) => message.role === "tool");
          if (request.messages.some((message) => message.role === "user" && String(message.content).startsWith("(Note from Arviro, not the user: check your answer"))) {
            if (last.role !== "tool") return search("cooling a burn");
            line({ role: "assistant", content: PAGE });
            return finish();
          }
          if (request.model === "maker-none" && noteIs("now make what the user asked for")) { line({ role: "assistant", content: "I could not find that in the library." }); return finish(); }
          if (noteIs("the user asks you to make") || (request.tools && !fromArviro)) {
            if (request.model === "maker-searcher") return search(`burn ${request.messages.length}`);
            if (!looked) return search(question);
            line({ role: "assistant", content: request.model === "maker-eager" ? PAGE : "READY" });
            return finish();
          }
          if (request.think !== false && request.model === "maker-thinker") {
            for (let index = 0; index < 50; index += 1) line({ role: "assistant", content: "", thinking: "hmm " });
            return finish();
          }
          if (request.think !== false && request.model === "maker-silent") return finish();
          if (request.model === "maker-long") {
            line({ role: "assistant", content: PAGE.slice(0, 120) });
            res.write(`${JSON.stringify({ model: request.model, message: { role: "assistant", content: "" }, done: true, done_reason: "length" })}\n`);
            return res.end();
          }
          line({ role: "assistant", content: PAGE.slice(0, 40) });
          line({ role: "assistant", content: PAGE.slice(40) });
          return finish();
        }
        // "rescuer" searches, then ends its turn without an answer; asked again with excerpts, it answers.
        if (request.model === "rescuer") {
          if (last.role === "user" && !fromArviro) return search(last.content);
          if (last.role === "tool") { line({ role: "assistant", content: "<tool_call>{\"name\": \"search_library\"}</tool_call>" }); return finish(); }
          line({ role: "assistant", content: "From the excerpts: cool it for ten minutes." });
          return finish();
        }
        // "overthinker" thinks on and on while it may think; told to stop, it answers.
        if (request.model === "overthinker") {
          if (request.think === false) { line({ role: "assistant", content: "Short answer." }); return finish(); }
          for (let index = 0; index < 50; index += 1) line({ role: "assistant", content: "", thinking: "hmm " });
          return finish();
        }
        // "searcher" searches as long as it gets tools, each time with other words.
        if (request.model === "searcher") {
          if (request.tools) return search(`burn ${request.messages.length}`);
          line({ role: "assistant", content: "Final answer from what I found." });
          return finish();
        }
        // "garbler" writes a tool call that Ollama cannot read, the first time; "garbler-always" every time.
        if (request.model.startsWith("garbler")) {
          garbled[request.model] = (garbled[request.model] || 0) + 1;
          if (request.model === "garbler-always" || garbled[request.model] === 1) {
            line({ role: "assistant", content: "Let me " });
            res.write(`${JSON.stringify({ error: "expected element type <function> but have <parameter>" })}\n`);
            return res.end();
          }
          if (last.role === "user") return search(last.content);
          line({ role: "assistant", content: "Answer after a second try." });
          return finish();
        }
        // "silent" returns nothing at all the first time (no text, no tool call, no error); "silent-always" every time.
        if (request.model.startsWith("silent")) {
          garbled[request.model] = (garbled[request.model] || 0) + 1;
          if (request.model === "silent-always" || garbled[request.model] === 1) return finish();
          line({ role: "assistant", content: "Answer after a silent round." });
          return finish();
        }
        // "checker" says it found nothing, and finds it when asked to check; "checker-right" answers and repeats its answer;
        // "checker-silent" returns nothing in the check; "checker-remark" only says that nothing needs to change.
        if (request.model.startsWith("checker")) {
          const first = request.model === "checker" ? "I could not find that in the library."
            : request.model === "checker-long" ? `I could not find that in the library. ${"I searched the manuals and the notes without a result. ".repeat(5)}`
            : `Cool a burn under running water for ten minutes. ${"Keep the person warm. ".repeat(10)}Source: manuals/first-aid.md`;
          const checking = request.messages.some((message) => message.role === "user" && String(message.content).startsWith("(Note from Arviro, not the user: check your answer"));
          if (!checking) {
            if (last.role === "user") return search(last.content);
            line({ role: "assistant", content: first });
            return finish();
          }
          if (request.model === "checker-silent") return finish();
          // "checker-thinker" thinks on and on in the check while it may think.
          if (request.model === "checker-thinker" && request.think !== false) {
            for (let index = 0; index < 50; index += 1) line({ role: "assistant", content: "", thinking: "hmm " });
            return finish();
          }
          if (request.model === "checker-thinker") { line({ role: "assistant", content: first }); return finish(); }
          if (request.model === "checker-remark") { line({ role: "assistant", content: "Nothing needs to change." }); return finish(); }
          if (request.model === "checker-right") { line({ role: "assistant", content: first }); return finish(); }
          // "checker-long": a long "not found", then two short sentences with the answer.
          if (request.model === "checker-long") { line({ role: "assistant", content: "Cool a burn for ten minutes. Source: manuals/first-aid.md" }); return finish(); }
          if (last.role !== "tool") return search("cooling a burn");
          line({ role: "assistant", content: "Cool a burn for ten minutes. Source: manuals/first-aid.md" });
          return finish();
        }
        // "citer" searches once and then names a document and a title it never saw.
        if (request.model === "citer") {
          if (last.role === "user") return search(last.content);
          line({ role: "assistant", content: "Cool it (manuals/first-aid.md, library/manuals/first-aid.md, manuals/made-up.md).\n\nSources: First aid at home; Imaginary Guide (library)" });
          return finish();
        }
        // "counter" searches once and then gives figures that no result showed, beside one the user gave.
        if (request.model === "counter") {
          // Asked to check, it takes the figures out when they are named, and only then.
          const check = request.messages.find((message) => message.role === "user" && String(message.content).startsWith("(Note from Arviro, not the user: check your answer"));
          if (check) {
            line({ role: "assistant", content: /"75 minutes", "68 °F" stand in none of them and not in the question\./.test(check.content) ? "Cool it for ten minutes (manuals/first-aid.md)." : "No figures were named." });
            return finish();
          }
          if (last.role === "user") return search(last.content);
          line({ role: "assistant", content: "Cool it for 75 minutes with water of 68 °F, also for a child of 12 (manuals/first-aid.md)." });
          return finish();
        }
        // "dater" calculates once and then writes the date of the note behind the question and the result with a
        // decimal comma and a trailing zero, beside a figure of its own.
        if (request.model === "dater") {
          if (last.role === "user") {
            line({ role: "assistant", content: "", tool_calls: [{ function: { name: "calculate", arguments: { expression: "819 / 2" } } }] });
            return finish();
          }
          const date = /it is now \w+day (\d{1,2} \w+ \d{4}), (\d{2}:\d{2})/.exec(request.dateNote || "");
          line({ role: "assistant", content: `Today is ${date?.[1]}, ${date?.[2]}. Each person gets 409,50 litres, and the water keeps for 88 days.` });
          return finish();
        }
        // "repeater" searches, then writes a sentence and one word over and over; "repeat-checker" answers well and
        // repeats itself only in the check round.
        if (request.model === "repeater" || request.model === "repeat-checker") {
          const checking = request.messages.some((message) => message.role === "user" && String(message.content).startsWith("(Note from Arviro, not the user: check your answer"));
          if (last.role === "user" && !checking) return search(last.content);
          if (request.model === "repeat-checker" && !checking) { line({ role: "assistant", content: "Cool a burn for ten minutes (manuals/first-aid.md)." }); return finish(); }
          line({ role: "assistant", content: "Boil the water first. " });
          for (let index = 0; index < 200; index += 1) line({ role: "assistant", content: "水" });
          return finish();
        }
        // A "slow" model thinks forever: the connection stays open until the client gives up.
        if (request.model === "slow") return line({ role: "assistant", content: "", thinking: "Hmm" });
        // A "looping" model thinks until num_predict cuts it off, without any answer.
        if (request.model === "looping") { line({ role: "assistant", content: "", thinking: "Wait, should I? No. Wait, should I? No." }); res.write(`${JSON.stringify({ model: request.model, message: { role: "assistant", content: "" }, done: true, done_reason: "length" })}\n`); return res.end(); }
        if (last.role === "user") {
          line({ role: "assistant", content: "", thinking: "The user asks about " });
          line({ role: "assistant", content: "", thinking: "the library; I should search." });
          line({ role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: { source: "library", query: last.content } } }] });
          line({ role: "assistant", content: "" }, true);
        } else {
          line({ role: "assistant", content: "Based on the library: " });
          line({ role: "assistant", content: `${last.content.slice(0, 40)}` });
          line({ role: "assistant", content: "" }, true);
        }
        res.end();
      });
      return;
    }
    if (req.url === "/api/pull") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const { model } = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
        res.write(`${JSON.stringify({ status: "pulling layer", digest: "sha256:abc", total: 1000, completed: 500 })}\n`);
        res.write(`${JSON.stringify({ status: "pulling layer", digest: "sha256:abc", total: 1000, completed: 1000 })}\n`);
        res.write(`${JSON.stringify({ status: "success" })}\n`);
        models.push(`${model}:latest`);
        res.end();
      });
      return;
    }
    // A request to unload a model (keep_alive 0).
    if (req.url === "/api/generate") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => { unloads.push(JSON.parse(body)); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ done: true, done_reason: "unload" })); });
      return;
    }
    res.writeHead(404); res.end();
  });
  return { node, models, chats, unloads, start: () => new Promise((resolve) => node.listen(0, "127.0.0.1", resolve)), url: () => `http://127.0.0.1:${node.address().port}` };
}

/** Send a chat turn and collect the streamed events. */
async function chatTurn(base, body, headers = {}) {
  const response = await fetch(`${base}/admin/api/chat`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  const events = response.headers.get("content-type")?.includes("ndjson") ? text.trim().split("\n").map((line) => JSON.parse(line)) : [JSON.parse(text)];
  return { status: response.status, events };
}

function writeConfig(extra = {}) {
  fs.writeFileSync(configPath, JSON.stringify({
    dataDir: path.join(fixture.root, "admin-data"),
    sources: { library: { path: fixture.library, description: "Test library" }, wiki: { path: fixture.wiki, description: "Private notes", private: true } },
    kiwix: { zimDir: fixture.zimDir },
    maps: { regions: { test: path.join(fixture.root, "maps/test.osm.pbf") } },
    embedding: { provider: "none" },
    server: { port: 0 },
    tools: { osmium: path.join(fixture.root, "bin/osmium"), pdftotext: path.join(fixture.root, "bin/pdftotext"), kiwixServe: false },
    library: { kiwixCatalog: `${remote.url}/catalog/v2`, geofabrikIndex: `${remote.url}/geofabrik/index-v1-nogeom.json`, downloads: [], keepAwake: false },
    ...extra,
  }, null, 2));
}

async function startServer(serverOptions = {}, extra = {}) {
  writeConfig({ server: { port: 0, ...serverOptions }, ...extra });
  const arviro = createArviro(loadConfig(configPath), {});
  return startHttpServer(arviro, { guard: createGuard(), version: "9.9.9", admin: { platform: "darwin", binDir: path.join(fixture.root, "user-bin"), kiwixToolsUrl: kiwixTools.url } });
}

before(async () => {
  await remote.start();
  await kiwixTools.start();
  ollama = startFakeOllama();
  await ollama.start();
  server = await startServer();
});
after(async () => {
  await server.close();
  await remote.close();
  await kiwixTools.close();
  ollama.node.close();
  ollama.node.closeAllConnections();
  fixture.cleanup();
});

const api = async (route, { method = "GET", body, headers = {}, base = server.url } = {}) => {
  const response = await fetch(`${base}/admin/api/${route}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};
const sourcesOnMcp = async (scope = "all") => {
  const response = await fetch(`${server.url}/${scope === "public" ? "public/mcp" : "mcp"}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const { result } = await response.json();
  return result.tools[0].inputSchema.properties.source.enum;
};
/** Everything the MCP endpoint tells a chat app about its tools. */
const toolsOnMcp = async () => {
  const response = await fetch(`${server.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  return (await response.json()).result.tools;
};
const waitForJob = async () => {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const { body } = await api("jobs");
    if (body.job.status !== "running") return body.job;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the job did not finish");
};

test("the page, the redirect and the health endpoint", async () => {
  const page = await fetch(`${server.url}/admin/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await page.text(), /<title>Arviro<\/title>/);
  assert.equal((await fetch(`${server.url}/admin/app.js`)).status, 200);
  assert.equal((await fetch(`${server.url}/admin/style.css`)).status, 200);
  assert.equal((await fetch(`${server.url}/admin/markdown.js`)).status, 200);
  assert.equal((await fetch(`${server.url}/admin/speech.js`)).status, 200);
  assert.equal((await fetch(`${server.url}/admin/languages.js`)).status, 200);
  assert.equal((await fetch(`${server.url}/admin/chatview.js`)).status, 200);
  // The chat page's own files are not the admin page's.
  assert.equal((await fetch(`${server.url}/admin/chat.html`)).status, 404);
  assert.equal((await fetch(`${server.url}/admin/chat.js`)).status, 404);
  assert.equal((await fetch(`${server.url}/admin/../package.json`)).status, 404);
  assert.equal((await fetch(`${server.url}/admin/nope.html`)).status, 404);
  const root = await fetch(`${server.url}/`, { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/admin/");
  assert.equal((await (await fetch(`${server.url}/health`)).json()).endpoints.admin, "/admin/");
  assert.equal((await fetch(`${server.url}/public/admin/`)).status, 404);
});

test("the overview checks the environment and lists the library", async () => {
  const { status, body } = await api("overview");
  assert.equal(status, 200);
  assert.equal(body.version, "9.9.9");
  assert.equal(body.config.path, configPath);
  assert.equal(body.config.missing, false);
  const byId = Object.fromEntries(body.checks.map((check) => [check.id, check]));
  assert.equal(byId.config.ok, true);
  assert.equal(byId.sources.ok, true);
  assert.equal(byId["kiwix-serve"].ok, false);
  assert.match(byId["kiwix-serve"].advice.url, /kiwix-tools/);
  assert.equal(byId["kiwix-serve"].fix, "kiwix-tools");
  assert.equal(byId.pdftotext.ok, true);
  assert.equal(byId.embeddings.detail, "disabled; only literal matches are found");
  assert.equal(byId.index.ok, false);
  assert.equal(byId.index.fix, "index");
  assert.deepEqual(body.sources.map((source) => source.id), ["library", "wiki", "wikipedia", "wikivoyage", "maps"]);
  assert.ok(body.library.some((row) => row.id === "wikipedia_nl_all_nopic" && row.managed === false));
  assert.equal(body.defaults.zimDir, fixture.zimDir);
  assert.equal(body.job, null);
});

test("the name and the line of a source for readers are kept in the configuration file, for a source of any kind", async () => {
  const before = (await api("overview")).body.sources;
  assert.ok(before.every((source) => source.reader === undefined));
  for (const [id, name, about, group] of [["library", " House  manuals ", "First aid and appliances", " House "], ["wikipedia", "Wikipedia", ""], ["maps", "The map", "Places and distances"]]) {
    const saved = await api("source-names", { method: "POST", body: { id, name, about, group } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }
  assert.deepEqual(readRawConfig(configPath).chat.sourceNames, { library: { name: "House manuals", about: "First aid and appliances", group: "House" }, wikipedia: { name: "Wikipedia" }, maps: { name: "The map", about: "Places and distances" } });
  const overview = (await api("overview")).body;
  assert.deepEqual(overview.sources.find((source) => source.id === "library").reader, { name: "House manuals", about: "First aid and appliances", group: "House" });
  assert.match(overview.checks.find((check) => check.id === "source-names").detail, /^no name on the chat page yet for: /);
  // The model is told nothing of it: the tools describe the sources as before.
  assert.doesNotMatch(JSON.stringify(await toolsOnMcp()), /House manuals|First aid and appliances/);
  // Not a source, or no id: refused. Both fields empty takes the entry away, and the last one the setting.
  assert.equal((await api("source-names", { method: "POST", body: { id: "no-such-source", name: "x" } })).status, 400);
  assert.equal((await api("source-names", { method: "POST", body: { name: "x" } })).status, 400);
  for (const id of ["library", "wikipedia", "maps"]) assert.equal((await api("source-names", { method: "POST", body: { id, name: "", about: " ", group: "" } })).status, 200);
  assert.equal(readRawConfig(configPath).chat?.sourceNames, undefined);
});

test("a document folder is added to the configuration file and served at once", async () => {
  const folder = path.join(fixture.root, "outside");
  const added = await api("sources", { method: "POST", body: { id: "extra", path: folder, description: "Extra documents", private: true } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const raw = readRawConfig(configPath);
  assert.deepEqual(raw.sources.extra, { path: folder, description: "Extra documents", private: true });
  assert.equal(raw.embedding.provider, "none", "other settings are kept");
  assert.ok((await sourcesOnMcp()).includes("extra"));
  assert.ok(!(await sourcesOnMcp("public")).includes("extra"), "a private source stays off the public endpoint");

  const missing = await api("sources", { method: "POST", body: { id: "nope", path: path.join(fixture.root, "does-not-exist") } });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /does not exist/);
  const badId = await api("sources", { method: "POST", body: { id: "Bad Id", path: folder } });
  assert.equal(badId.status, 400);

  const removed = await api("sources/remove", { method: "POST", body: { id: "extra" } });
  assert.equal(removed.status, 200);
  assert.equal(readRawConfig(configPath).sources.extra, undefined);
  assert.ok(!(await sourcesOnMcp()).includes("extra"));
});

test("downloads are added from the catalogues and removed again", async () => {
  const zim = await api("downloads", { method: "POST", body: { zim: "wikipedia_nl_all_nopic" } });
  assert.equal(zim.status, 200, JSON.stringify(zim.body));
  assert.deepEqual(zim.body.downloads, [{ id: "wikipedia_nl_all_nopic", kind: "zim" }]);
  const map = await api("downloads", { method: "POST", body: { map: "testland", url: `${remote.url}/europe/testland-latest.osm.pbf` } });
  assert.equal(map.status, 200, JSON.stringify(map.body));
  const raw = readRawConfig(configPath);
  assert.deepEqual(raw.library.downloads, [{ zim: "wikipedia_nl_all_nopic" }, { map: "testland", url: `${remote.url}/europe/testland-latest.osm.pbf` }]);
  assert.equal(raw.maps.regions.testland, path.join(fixture.root, "admin-data", "maps", "testland-latest.osm.pbf"));
  assert.ok(map.body.library.some((row) => row.id === "testland" && row.exists === false));
  assert.equal((await api("downloads", { method: "POST", body: { map: "x", url: "https://example.org/not-a-map.zip" } })).status, 400);
  assert.equal((await api("downloads", { method: "POST", body: {} })).status, 400);

  const gone = await api("downloads/remove", { method: "POST", body: { id: "testland" } });
  assert.equal(gone.status, 200);
  const after = readRawConfig(configPath);
  assert.deepEqual(after.library.downloads, [{ zim: "wikipedia_nl_all_nopic" }]);
  assert.equal(after.maps.regions.testland, undefined, "a region without a file is removed with its download");
  assert.equal(after.maps.regions.test, path.join(fixture.root, "maps/test.osm.pbf"));
});

test("the catalogue offers curated entries and search results", async () => {
  const curatedOnly = await api("catalogue?kind=zim");
  assert.equal(curatedOnly.status, 200);
  assert.ok(curatedOnly.body.curated.every((item) => item.kind === "zim" && item.language === "eng"), "English to start with");
  assert.deepEqual(curatedOnly.body.results, [], "without a search only the curated choices are shown");
  const dutch = await api("catalogue?kind=zim&lang=nld");
  assert.ok(dutch.body.curated.length > 0 && dutch.body.curated.every((item) => item.language === "nld" || item.practical));
  // Practical know-how exists mostly in English: it is offered next to the Dutch books, where there is no Dutch edition.
  const names = dutch.body.curated.map((item) => item.name);
  assert.ok(names.includes("ifixit_nl_all") && !names.includes("ifixit_en_all"), "the Dutch edition, not the English one as well");
  assert.ok(names.includes("mdwiki_en_all_maxi") && names.includes("nhs.uk_en_medicines"));
  assert.ok(names.indexOf("wikipedia_nl_all_nopic") < names.indexOf("mdwiki_en_all_maxi"), "the language's own books come first");
  assert.ok(!names.includes("wikipedia_en_all_nopic"), "an English encyclopedia is not practical know-how");
  assert.deepEqual(dutch.body.results, [], "a language alone does not search the whole catalogue");
  assert.ok((await api("catalogue?kind=map&lang=nld")).body.curated.some((item) => item.id === "nl"));
  assert.ok(!(await api("catalogue?kind=map")).body.curated.some((item) => item.id === "nl"), "the Netherlands is not a default");
  const zim = await api("catalogue?kind=zim&query=wikipedia");
  // The name to add is the series of the file, flavour included; the catalogue's own <name> leaves it out.
  assert.deepEqual(zim.body.results.map((book) => book.name), ["wikipedia_nl_all_maxi", "wikipedia_nl_all_nopic"]);
  const nopic = zim.body.results[1];
  assert.equal(nopic.edition, "2026-09");
  assert.equal(nopic.bytes, remote.ZIM_BYTES.length);
  assert.equal(nopic.summary, "Dutch Wikipedia & more (nopic)", "entities are decoded");
  assert.deepEqual((await api("catalogue?kind=zim&query=zzz")).body.results, []);
  assert.deepEqual((await api("catalogue?kind=map")).body.results, []);
  const maps = await api("catalogue?kind=map&query=test");
  assert.deepEqual(maps.body.results.map((region) => [region.id, region.suggestedId]), [["europe/testland", "testland"]]);
  assert.equal((await api("catalogue?kind=map&query=europe")).body.results.length, 2, "a region without a pbf URL is left out");

  const feed = parseCatalogueFeed(remote.catalogFeed("https://download.example"));
  assert.equal(feed[0].title, "Wikipedia");
  assert.equal(feed[0].language, "nld");
  assert.equal(feed[0].flavour, "maxi");
  // The number of pages goes to the page, which warns for a large book with a handful of pages (PDF files behind a list).
  assert.deepEqual(feed.map((book) => book.articles), [3078764, 3078764]);
  assert.equal(zim.body.results[0].articles, 3078764);
  assert.equal(parseCatalogueFeed(remote.catalogFeed("https://download.example").replaceAll(/<articleCount>.*<\/articleCount>/g, ""))[0].articles, null, "an entry without a count gets no warning");
  assert.equal(parseCatalogueFeed(remote.catalogFeed("https://download.example").replaceAll(/<articleCount>.*<\/articleCount>/g, "<articleCount>many</articleCount>"))[0].articles, null);
  // The starting list holds no book that is known to be a collection of PDF files behind a list: nothing in it can be found.
  assert.ok(!CURATED.some((item) => /^zimgit-|military-medicine/.test(item.name || "")));
  assert.equal(regionIdFor("europe/great-britain"), "great-britain");
  assert.deepEqual(parseGeofabrikIndex({ features: [{ properties: { id: "a", urls: { pbf: "u" } } }, { properties: {} }] }), [{ id: "a", name: "a", parent: null, url: "u" }]);
  assert.deepEqual(CURATED_LANGUAGES, ["eng", "nld", "deu", "fra"]);
  assert.ok(curatedFor("map", "nld").some((item) => item.id === "nl"));
  // Every curated book has a name the download list accepts and gives a source id of its own.
  const books = CURATED.filter((item) => item.kind === "zim").map((item) => item.name);
  const curatedConfig = normalizeConfig({ kiwix: { zimDir: path.join(fixture.root, "no-such-zim") }, library: { downloads: books.map((zim) => ({ zim })) } });
  assert.equal(curatedConfig.library.downloads.length, books.length);
  assert.equal(new Set(books).size, books.length);
  // A practical book says roughly how large it is before it is added.
  assert.ok(CURATED.filter((item) => item.practical).every((item) => /^\d+(?:\.\d)? (?:MB|GB)$/.test(item.size)));
  assert.ok(curatedFor("zim", "xyz").every((item) => item.language === "eng"), "an unknown language gives the English choices");
  assert.ok(CURATED.every((item) => item.kind === "map" ? /^https:\/\/download\.geofabrik\.de\/.*-latest\.osm\.pbf$/.test(item.url) : /^[a-z0-9.-]+_[a-z]{2}(?:_|$)/.test(item.name)));
});

test("jobs run one at a time: the index, a library check and a library update", async () => {
  const started = await api("jobs", { method: "POST", body: { job: "index" } });
  assert.equal(started.status, 202);
  assert.equal(started.body.job.name, "index");
  const busy = await api("jobs", { method: "POST", body: { job: "index" } });
  assert.equal(busy.status, 400);
  assert.match(busy.body.error, /still running/);
  const finished = await waitForJob();
  assert.equal(finished.status, "done", finished.error);
  assert.ok(finished.result.documents.indexed > 0);
  assert.equal((await api("overview")).body.index.exists, true);

  await api("jobs", { method: "POST", body: { job: "library-check" } });
  const checked = await waitForJob();
  assert.equal(checked.status, "done", checked.error);
  assert.equal(checked.result[0].verdict, "newer");

  await api("jobs", { method: "POST", body: { job: "library-update", names: ["wikipedia_nl_all_nopic"] } });
  const updated = await waitForJob();
  assert.equal(updated.status, "done", updated.error);
  assert.equal(updated.result.downloaded, 1);
  assert.ok(updated.lines.some((line) => /downloaded wikipedia_nl_all_nopic_2026-09\.zim/.test(line)), updated.lines.join("\n"));
  assert.ok(updated.lines.some((line) => /1 downloaded, 0 failed/.test(line)), updated.lines.join("\n"));
  assert.ok(updated.lines.at(-1).includes("index updated"), updated.lines.join("\n"));
  assert.match(updated.lines[0], /^\d\d:\d\d:\d\d /);
  assert.ok(fs.existsSync(path.join(fixture.zimDir, `${remote.NEW_WIKIPEDIA}.zim`)));
  assert.ok(!fs.existsSync(path.join(fixture.zimDir, `${WIKIPEDIA_BOOK}.zim`)), "the old edition is removed");
  assert.ok((await api("overview")).body.sources.find((source) => source.id === "wikipedia").books.includes(remote.NEW_WIKIPEDIA), "the server now serves the new edition");
  assert.equal((await api("jobs", { method: "POST", body: { job: "dance" } })).status, 400);
}, { timeout: 60_000 });

test("the folder browser lists folders only, without hidden ones", async () => {
  const { status, body } = await api(`folders?path=${encodeURIComponent(fixture.library)}`);
  assert.equal(status, 200);
  assert.deepEqual(body.folders.map((folder) => folder.name), ["guides", "manuals", "vendor", "web"]);
  assert.equal(body.parent, fixture.root);
  assert.equal((await api(`folders?path=${encodeURIComponent(path.join(fixture.root, "nope"))}`)).status, 400);
  assert.equal(listFolders("~").path, listFolders("").path);
});

test("cross-site requests are refused and the page's own origin is accepted", async () => {
  const foreign = await api("jobs", { method: "POST", body: { job: "index" }, headers: { origin: "http://evil.example" } });
  assert.equal(foreign.status, 403);
  const own = await api("overview", { headers: { origin: server.url } });
  assert.equal(own.status, 200);
  const form = await fetch(`${server.url}/admin/api/jobs`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"job":"index"}' });
  assert.equal(form.status, 415);
  assert.equal((await fetch(`${server.url}/admin/api/overview`, { method: "DELETE" })).status, 405);
  assert.equal((await api("nope")).status, 400);
});

test("with a token the admin API needs it, and the page can be switched off", async () => {
  const other = await startServer({ authToken: "secret-token" });
  try {
    const page = await fetch(`${other.url}/admin/`);
    assert.equal(page.status, 200, "the page itself has no secrets");
    const refused = await api("overview", { base: other.url });
    assert.equal(refused.status, 401);
    assert.match(refused.body.error, /server\.authToken/);
    const allowed = await api("overview", { base: other.url, headers: { authorization: "Bearer secret-token" } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.config.server.hasToken, true);
  } finally {
    await other.close();
  }
  const off = await startServer({ admin: false });
  try {
    assert.equal((await fetch(`${off.url}/admin/`)).status, 404);
    // Without the admin page the address alone leads to the chat page.
    const start = await fetch(`${off.url}/`, { redirect: "manual" });
    assert.deepEqual([start.status, start.headers.get("location")], [302, "/chat/"]);
    assert.equal((await fetch(`${off.url}/admin`, { redirect: "manual" })).status, 404);
    assert.equal((await (await fetch(`${off.url}/health`)).json()).endpoints.admin, undefined);
  } finally {
    await off.close();
  }
  writeConfig();
});

test("a file from the web can be added to and removed from the download list", async () => {
  const url = `${remote.url}/docs/guide.pdf`;
  const added = await api("downloads", { method: "POST", body: { file: "web/guide.pdf", source: "library", url, checksum: "guide.pdf.sha256", note: "Example Org, CC BY 4.0" } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const item = added.body.downloads.find((entry) => entry.kind === "file");
  assert.deepEqual(item, { id: "library/web/guide.pdf", kind: "file", url, file: path.join(fixture.library, "web", "guide.pdf"), source: "library", note: "Example Org, CC BY 4.0" });
  const row = added.body.library.find((entry) => entry.id === "library/web/guide.pdf");
  assert.equal(row.exists, false);
  assert.equal(row.note, "Example Org, CC BY 4.0");
  assert.deepEqual(readRawConfig(configPath).library.downloads, [{ file: "web/guide.pdf", url, source: "library", checksum: "guide.pdf.sha256", note: "Example Org, CC BY 4.0" }]);
  // The same path again replaces the entry; a path outside the folder or an unknown folder is refused.
  await api("downloads", { method: "POST", body: { file: "web/guide.pdf", source: "library", url: `${remote.url}/docs/pinned.pdf` } });
  assert.equal(readRawConfig(configPath).library.downloads.length, 1);
  assert.equal(readRawConfig(configPath).library.downloads[0].url, `${remote.url}/docs/pinned.pdf`);
  assert.equal((await api("downloads", { method: "POST", body: { file: "../guide.pdf", source: "library", url } })).status, 400);
  assert.equal((await api("downloads", { method: "POST", body: { file: "guide.pdf", source: "nowhere", url } })).status, 400);
  assert.equal((await api("downloads", { method: "POST", body: { file: "guide.pdf", source: "library", url: "ftp://x/y" } })).status, 400);
  const removed = await api("downloads/remove", { method: "POST", body: { id: "library/web/guide.pdf" } });
  assert.equal(removed.status, 200);
  assert.deepEqual(readRawConfig(configPath).library.downloads, []);

  // By hand: a numbered series is one entry, and removing any of its files removes the entry.
  const raw = { sources: { docs: { path: fixture.library } }, library: { downloads: [] } };
  assert.throws(() => addFileDownload(raw, { source: "docs", file: "a/part-{n}.pdf", url: "https://example.org/{n}.pdf" }), /needs a "range"/);
  raw.library.downloads = [{ file: "a/part-{n}.pdf", url: "https://example.org/{n}.pdf", source: "docs", range: [1, 2] }];
  removeDownload(raw, "docs/a/part-2.pdf");
  assert.deepEqual(raw.library.downloads, []);
  assert.throws(() => removeDownload(raw, "docs/a/part-2.pdf"), /not in the download list/);
});

test("Environment suggests a chat model for this computer's memory, and the page can pull it", async () => {
  const GB = 1024 ** 3;
  assert.deepEqual([8, 16, 31, 32, 128].map((size) => recommendChatModel(size * GB).model), ["granite4.2:3b", "granite4.2", "granite4.2", "qwen3.6", "qwen3.6"]);
  assert.equal(recommendChatModel(24 * GB).gigabytes, 24);
  assert.equal(isEmbeddingModel("qwen3-embedding:0.6b"), true);
  assert.equal(isEmbeddingModel("granite4.2"), false);

  const config = loadConfig(configPath);
  const arviro = createArviro(config, {});
  try {
    const withOllama = (extra) => ({ ...config, embedding: { provider: "ollama", url: ollama.url(), model: "test-embed", dimensions: 8 }, chat: { ...config.chat, ...extra } });
    const before = [...ollama.models];
    // Only an embedding model in Ollama: no chat model yet, with a suggestion for 16 GB.
    ollama.models.splice(0, ollama.models.length, "test-embed:latest");
    let checks = await checkEnvironment(withOllama({}), arviro.status(), { platform: "darwin", memoryBytes: 16 * GB });
    let chatCheck = checks.find((check) => check.id === "chat-model");
    assert.equal(chatCheck.ok, false);
    assert.match(chatCheck.detail, /none yet; for this computer \(16 GB\): 16 to 31 GB: Granite 4\.2/);
    assert.equal(chatCheck.advice.command, "ollama pull granite4.2");
    assert.equal(chatCheck.fix, "ollama-pull-chat");
    // A chat model is there: fine, with the suggestion when it is another one.
    ollama.models.push("chatty:latest");
    checks = await checkEnvironment(withOllama({}), arviro.status(), { platform: "darwin", memoryBytes: 64 * GB });
    chatCheck = checks.find((check) => check.id === "chat-model");
    assert.equal(chatCheck.ok, true);
    assert.equal(chatCheck.detail, "chatty:latest; for this computer (64 GB) Arviro suggests qwen3.6");
    // chat.model that is not installed.
    checks = await checkEnvironment(withOllama({ model: "missing:7b" }), arviro.status(), { platform: "darwin", memoryBytes: 64 * GB });
    chatCheck = checks.find((check) => check.id === "chat-model");
    assert.equal(chatCheck.ok, false);
    assert.equal(chatCheck.advice.command, "ollama pull missing:7b");
    ollama.models.splice(0, ollama.models.length, ...before);
  } finally {
    arviro.close();
  }

  // The page pulls chat.model through the same job as the embedding model.
  const modelsBefore = [...ollama.models];
  const other = await startServer({}, { embedding: { provider: "ollama", url: ollama.url(), model: "test-embed" }, chat: { model: "fresh-chat:8b" } });
  try {
    await api("jobs", { method: "POST", body: { job: "ollama-pull-chat" }, base: other.url });
    let job;
    do { job = (await api("jobs", { base: other.url })).body.job; await new Promise((resolve) => setTimeout(resolve, 50)); } while (job.status === "running");
    assert.equal(job.status, "done", job.error);
    assert.equal(job.name, "pull fresh-chat:8b");
    assert.ok(ollama.models.includes("fresh-chat:8b:latest"));
    const models = (await api("chat/models", { base: other.url })).body;
    // The default is the name as Ollama lists it, with its tag, so that the page can select it.
    assert.equal(models.default, "fresh-chat:8b:latest");
    assert.ok(models.models.includes(models.default));
    assert.ok(["qwen3.6", "granite4.2", "granite4.2:3b"].includes(models.suggested));
  } finally {
    await other.close();
    ollama.models.splice(0, ollama.models.length, ...modelsBefore);
  }
  writeConfig();
});

test("the page can install kiwix-tools itself", async () => {
  const started = await api("jobs", { method: "POST", body: { job: "kiwix-tools" } });
  assert.equal(started.status, 202);
  const job = await waitForJob();
  assert.equal(job.status, "done", job.error);
  assert.equal(job.result.version, "3.10.0");
  assert.equal(job.result.file, path.join(fixture.root, "user-bin", "kiwix-serve"));
  assert.ok(fs.existsSync(job.result.file));
  assert.ok(job.lines.some((line) => /installed kiwix-serve 3\.10\.0/.test(line)), job.lines.join("\n"));
});

test("Ollama is checked and a missing model can be pulled from the page", async () => {
  const other = await startServer({}, { embedding: { provider: "ollama", url: ollama.url(), model: "test-embed" } });
  try {
    const before = await api("overview", { base: other.url });
    const model = before.body.checks.find((check) => check.id === "embedding-model");
    assert.equal(model.ok, false);
    assert.equal(model.fix, "ollama-pull");
    assert.equal(model.advice.command, "ollama pull test-embed");
    assert.equal(before.body.checks.find((check) => check.id === "ollama").ok, true);
    await api("jobs", { method: "POST", body: { job: "ollama-pull" }, base: other.url });
    let job;
    do { job = (await api("jobs", { base: other.url })).body.job; await new Promise((resolve) => setTimeout(resolve, 50)); } while (job.status === "running");
    assert.equal(job.status, "done", job.error);
    assert.ok(job.lines.some((line) => /pulling layer: 50%/.test(line)), job.lines.join("\n"));
    assert.ok(job.lines.some((line) => /100%/.test(line)));
    const after = await api("overview", { base: other.url });
    assert.equal(after.body.checks.find((check) => check.id === "embedding-model").ok, true);
  } finally {
    await other.close();
  }
  writeConfig();
});

test("the chat answers with the library tools through Ollama", async () => {
  fs.writeFileSync(path.join(fixture.root, "prompt.md"), "You are {{assistantName}}, the test assistant. Sign as {{assistantName}}.\n");
  const other = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", systemPrompt: path.join(fixture.root, "prompt.md"), assistantName: "Bieb" } });
  try {
    const models = await api("chat/models", { base: other.url });
    assert.deepEqual(models.body.models, ["chatty:latest"], "embedding models are left out");
    assert.equal(models.body.default, "chatty:latest");
    // chat.model without its tag is the same model: the default is the name in the list.
    const untagged = await startServer({}, { chat: { url: ollama.url(), model: "chatty" } });
    try {
      assert.equal((await api("chat/models", { base: untagged.url })).body.default, "chatty:latest");
    } finally {
      await untagged.close();
    }

    ollama.chats.length = 0;
    const { status, events } = await chatTurn(other.url, { messages: [{ role: "user", content: "How long should I cool a burn?" }] });
    assert.equal(status, 200);
    const types = events.map((event) => event.type);
    assert.deepEqual(types, ["thinking", "thinking", "message", "tool", "toolResult", "message", "token", "token", "message", "turn", "done"], JSON.stringify(events));
    const turn = events.find((event) => event.type === "turn");
    assert.deepEqual(turn.seen, [{ source: "library", path: "manuals/first-aid.md", title: "First aid at home" }]);
    assert.deepEqual(turn.read, []);
    assert.equal(turn.looked, true);
    assert.equal(events.filter((event) => event.type === "thinking").map((event) => event.text).join(""), "The user asks about the library; I should search.");
    const tool = events.find((event) => event.type === "tool");
    assert.deepEqual(tool, { type: "tool", name: "search_library", args: { source: "library", query: "How long should I cool a burn?" } });
    const result = events.find((event) => event.type === "toolResult");
    assert.match(result.text, /manuals\/first-aid\.md/);
    assert.match(result.text, /lukewarm running water/);
    const answer = events.filter((event) => event.type === "token").map((event) => event.text).join("");
    assert.match(answer, /^Based on the library: /);
    const history = events.filter((event) => event.type === "message").map((event) => event.message);
    assert.equal(history[0].tool_calls[0].function.name, "search_library");
    assert.equal(history[1].role, "tool");
    assert.equal(history[1].tool_name, "search_library");
    assert.equal(history[2].content, answer);

    // What Ollama was sent: the system prompt from the file, the tools with their MCP descriptions, and the tool result.
    assert.equal(ollama.chats.length, 2);
    assert.equal(ollama.chats[0].messages[0].role, "system");
    assert.equal(ollama.chats[0].messages[0].content, "You are Bieb, the test assistant. Sign as Bieb.", "the assistant's name is filled in everywhere");
    assert.deepEqual(ollama.chats[0].tools.map((tool) => tool.function.name), ["search_library", "read_document", "calculate"]);
    assert.deepEqual(ollama.chats[0].tools[0].function.parameters.properties.source.enum, ["library", "wiki", "wikipedia", "wikivoyage", "maps"]);
    assert.equal(ollama.chats[0].options.num_ctx, 16_384);
    assert.equal(ollama.chats[0].options.num_predict, 8192);
    assert.equal("think" in ollama.chats[0], false, "thinking is left to the model unless chat.think is set");
    assert.equal(ollama.chats[1].messages.at(-1).role, "tool");
    assert.match(ollama.chats[1].messages.at(-1).content, /first-aid/);

    // The next turn carries the history the page kept.
    const second = await chatTurn(other.url, { messages: [...history.slice(0, 0), { role: "user", content: "How long should I cool a burn?" }, ...history, { role: "user", content: "And bleeding?" }] });
    assert.equal(second.status, 200);
    assert.equal(ollama.chats.at(-2).messages.length, 6, "system, user, assistant, tool, assistant, user");

    const noTools = await chatTurn(other.url, { messages: [{ role: "user", content: "hi" }], model: "no-tools" });
    assert.equal(noTools.status, 400);
    assert.match(noTools.events[0].error, /cannot call tools/);
    const wrongOrder = await chatTurn(other.url, { messages: [{ role: "assistant", content: "x" }] });
    assert.equal(wrongOrder.status, 400);
    assert.match(wrongOrder.events[0].error, /last message must be from the user/);
  } finally {
    await other.close();
  }
  const noOllama = await chatTurn(server.url, { messages: [{ role: "user", content: "hi" }], model: "chatty:latest" });
  assert.equal(noOllama.status, 400);
  assert.match(noOllama.events[0].error, /needs Ollama/);
  // Without chat.url and without Ollama for embeddings, no Ollama address is assumed (an Ollama on this machine must not matter).
  const models = (await api("chat/models")).body;
  assert.deepEqual(models.models, []);
  assert.match(models.error, /set chat\.url/);
  writeConfig();
});

test("a photo goes to Ollama with its question, only to a model that can see, and only the newest few", async () => {
  const other = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest" } });
  const photo = `data:image/png;base64,${TINY_PNG}`;
  const errorOf = (turn) => turn.events.find((event) => event.error || event.type === "error");
  try {
    ollama.chats.length = 0;
    const seen = await chatTurn(other.url, { messages: [{ role: "user", content: "How do I treat this?", images: [photo] }] });
    assert.equal(seen.status, 200);
    assert.deepEqual(ollama.chats[0].messages.at(-1), { role: "user", content: "How do I treat this?", images: [TINY_PNG] });
    // The tools are those of any question: a photo does not go into a tool.
    assert.ok(!JSON.stringify(seen.events.filter((event) => event.type === "tool")).includes(TINY_PNG));

    // Only the newest photos go along; a question with more than three is refused.
    ollama.chats.length = 0;
    const two = [`data:image/png;base64,${TINY_PNG}`, TINY_PNG];
    await chatTurn(other.url, { messages: [
      { role: "user", content: "first", images: two }, { role: "assistant", content: "An answer." },
      { role: "user", content: "second", images: two }, { role: "assistant", content: "Another answer." },
      { role: "user", content: "and now?" },
    ] });
    assert.deepEqual(ollama.chats[0].messages.slice(1).map((message) => message.images?.length ?? 0), [1, 0, 2, 0, 0]);
    const many = await chatTurn(other.url, { messages: [{ role: "user", content: "these", images: [photo, photo, photo, photo] }] });
    assert.match(errorOf(many).error || errorOf(many).message, /at most 3 photos/);
    const broken = await chatTurn(other.url, { messages: [{ role: "user", content: "this", images: [Buffer.from("not a picture at all").toString("base64")] }] });
    assert.match(errorOf(broken).error || errorOf(broken).message, /could not be read\. Send a JPEG, PNG, WebP or GIF picture/);

    // A model that cannot see says so for a question with a photo, and gets an earlier photo left out.
    ollama.chats.length = 0;
    const blind = await chatTurn(other.url, { messages: [{ role: "user", content: "How do I treat this?", images: [photo] }], model: "blind" });
    assert.match(errorOf(blind).error || errorOf(blind).message, /cannot see photos/);
    assert.equal(ollama.chats.length, 0);
    const later = await chatTurn(other.url, { messages: [{ role: "user", content: "this?", images: [photo] }, { role: "assistant", content: "An answer." }, { role: "user", content: "How long should I cool a burn?" }], model: "blind" });
    assert.equal(later.status, 200);
    assert.ok(ollama.chats.length > 0 && ollama.chats.every((request) => request.messages.every((message) => !message.images)));
  } finally {
    await other.close();
  }
});

test("a model that thinks for too long is cut off, and thinking can be switched off", async () => {
  const other = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", think: false, numPredict: 1024, timeoutSeconds: 1 } });
  try {
    ollama.chats.length = 0;
    const quick = await chatTurn(other.url, { messages: [{ role: "user", content: "hi" }] });
    assert.equal(quick.status, 200);
    assert.equal(ollama.chats[0].think, false);
    assert.equal(ollama.chats[0].options.num_predict, 1024);
    const looping = await chatTurn(other.url, { messages: [{ role: "user", content: "think hard" }], model: "looping" });
    assert.equal(looping.status, 200);
    const note = looping.events.find((event) => event.type === "token");
    assert.match(note.text, /used up its room on thinking/);
    assert.match(looping.events.find((event) => event.type === "message").message.content, /set chat\.think to false/);
    const slow = await chatTurn(other.url, { messages: [{ role: "user", content: "think hard" }], model: "slow" });
    assert.equal(slow.status, 200, "the stream had started");
    const last = slow.events.at(-1);
    assert.equal(last.type, "error");
    assert.match(last.message, /did not finish within 1 seconds/);
    assert.equal(slow.events[0].type, "thinking");
  } finally {
    await other.close();
  }
  writeConfig();
}, { timeout: 30_000 });

test("the chat helps small models: a last round without tools, a second try, a thinking budget and a source check", async () => {
  const other = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", maxRounds: 2, thinkBudget: 10 } });
  const types = (events) => events.map((event) => event.type);
  const answerOf = (events) => events.filter((event) => event.type === "message" && event.message.role === "assistant").at(-1).message.content;
  try {
    // A model that would search forever gets a last round without tools and a note to answer.
    ollama.chats.length = 0;
    const searcher = await chatTurn(other.url, { messages: [{ role: "user", content: "burns?" }], model: "searcher" });
    assert.equal(searcher.status, 200);
    assert.equal(ollama.chats.length, 3);
    assert.ok(ollama.chats[1].tools, "the rounds before the last have tools");
    assert.equal(ollama.chats[2].tools, undefined, "the last round has none");
    assert.match(ollama.chats[2].messages.at(-1).content, /^\(Note from Arviro, not the user: you have used all library lookups/);
    assert.match(ollama.chats[2].messages.at(-1).content, /only when a passage you got states it\. .*say that you did not find it and where you looked; do not fill it in from memory\. Do not call any more tools\.\)$/);
    assert.equal(answerOf(searcher.events), "Final answer from what I found.");
    assert.ok(!searcher.events.some((event) => event.type === "message" && /Note from Arviro/.test(event.message.content)), "the note is not kept in the conversation");

    // A model that ends its turn with a lookup written out as text is asked once more, with the excerpts and without tools.
    ollama.chats.length = 0;
    const rescued = await chatTurn(other.url, { messages: [{ role: "user", content: "How long should I cool a burn?" }], model: "rescuer" });
    assert.equal(rescued.status, 200);
    assert.ok(types(rescued.events).includes("retry"));
    assert.match(rescued.events.find((event) => event.type === "note").text, /asked once more/);
    assert.equal(answerOf(rescued.events), "From the excerpts: cool it for ten minutes.");
    const third = ollama.chats.at(-1);
    assert.equal(third.tools, undefined);
    assert.equal(third.think, false);
    assert.match(third.messages.at(-1).content, /^\(Note from Arviro, not the user: you cannot look anything else up[\s\S]*do not fill it in from memory\.\)\n\n[\s\S]*lukewarm running water/);
    assert.equal(rescued.events.find((event) => event.type === "turn").rescued, true);

    // Thinking past chat.thinkBudget is stopped; the model goes on without thinking and may still search.
    ollama.chats.length = 0;
    const overthinker = await chatTurn(other.url, { messages: [{ role: "user", content: "think" }], model: "overthinker" });
    assert.equal(overthinker.status, 200);
    assert.match(overthinker.events.find((event) => event.type === "note").text, /stopped after 10 tokens/);
    assert.ok(types(overthinker.events).filter((type) => type === "thinking").length <= 11);
    assert.equal(ollama.chats[1].think, false);
    assert.ok(ollama.chats[1].tools, "nothing was looked up yet, so the tools stay");
    assert.match(ollama.chats[1].messages.at(-1).content, /Search the library now if you need to/);
    assert.equal(answerOf(overthinker.events), "Short answer.");
    assert.equal(overthinker.events.find((event) => event.type === "turn").thinkCut, true);

    // A tool call Ollama cannot read: the round is asked once more, and what had streamed is taken back.
    ollama.chats.length = 0;
    const garbler = await chatTurn(other.url, { messages: [{ role: "user", content: "How long should I cool a burn?" }], model: "garbler" });
    assert.equal(garbler.status, 200);
    assert.equal(answerOf(garbler.events), "Answer after a second try.");
    assert.deepEqual(types(garbler.events).slice(0, 3), ["token", "retry", "note"]);
    assert.match(garbler.events.find((event) => event.type === "note").text, /could not read; the round was asked again/);
    assert.equal(garbler.events.find((event) => event.type === "turn").reasked, 1);
    assert.equal(ollama.chats.length, 3, "the first round twice, then the answer");
    assert.deepEqual(ollama.chats[1].messages, ollama.chats[0].messages, "the same round again");
    // It fails again: the turn ends with the error, as before.
    const always = await chatTurn(other.url, { messages: [{ role: "user", content: "hi" }], model: "garbler-always" });
    assert.equal(always.events.at(-1).type, "error");
    assert.equal(types(always.events).filter((type) => type === "note").length, 1);

    // A first round that returns nothing at all: asked once more; nothing again ends the turn with the usual line.
    ollama.chats.length = 0;
    const silent = await chatTurn(other.url, { messages: [{ role: "user", content: "hi" }], model: "silent" });
    assert.equal(answerOf(silent.events), "Answer after a silent round.");
    assert.match(silent.events.find((event) => event.type === "note").text, /returned nothing; the round was asked again/);
    assert.equal(silent.events.find((event) => event.type === "turn").reasked, 1);
    assert.equal(ollama.chats.length, 2);
    ollama.chats.length = 0;
    const silentAlways = await chatTurn(other.url, { messages: [{ role: "user", content: "hi" }], model: "silent-always" });
    assert.match(answerOf(silentAlways.events), /^\[The model gave no answer/);
    assert.equal(silentAlways.events.find((event) => event.type === "turn").reasked, 1);
    assert.equal(ollama.chats.length, 2, "asked again once, not more");

    // Sources it never saw are pointed out; the ones it saw are fine, with or without the source id in front.
    const citer = await chatTurn(other.url, { messages: [{ role: "user", content: "How long should I cool a burn?" }], model: "citer" });
    const turn = citer.events.find((event) => event.type === "turn");
    assert.deepEqual(turn.unverified, ["manuals/made-up.md", "Imaginary Guide (library)"]);
    assert.match(answerOf(citer.events), /\[Arviro did not find "manuals\/made-up\.md", "Imaginary Guide \(library\)" among the documents searched or read in this conversation/);
    assert.deepEqual(turn.figures, []);
    assert.equal(turn.ranOut, false);

    // Figures that no lookup showed and the user did not give are counted for `arviro eval`; the answer stays as it is.
    const counter = await chatTurn(other.url, { messages: [{ role: "user", content: "How long should I cool a burn of a child of 12?" }], model: "counter" });
    assert.deepEqual(counter.events.find((event) => event.type === "turn").figures, ["75 minutes", "68 °F"]);
    assert.doesNotMatch(answerOf(counter.events), /Arviro/);
    // A model that keeps writing the same word is stopped: the answer is what it wrote before that, with a word on why.
    const repeater = await chatTurn(other.url, { messages: [{ role: "user", content: "How do I make water safe?" }], model: "repeater" });
    assert.equal(answerOf(repeater.events), "Boil the water first.\n\n[The answer was stopped: the model kept writing the same words over and over.]");
    assert.equal(repeater.events.find((event) => event.type === "turn").repeatStopped, 1);
    assert.ok(repeater.events.some((event) => event.type === "note" && /kept writing the same words over and over; the round was stopped/.test(event.text)));
    assert.ok(repeater.events.filter((event) => event.type === "token" && event.text === "水").length < 40, "stopped soon, not at the end of the stream");
    // The date and time behind the question and a calculated result count as shown, in any spelling.
    const dater = await chatTurn(other.url, { messages: [{ role: "user", content: "How much water per person?" }], model: "dater" });
    assert.match(answerOf(dater.events), /^Today is \d{1,2} \w+ \d{4}, \d{2}:\d{2}\. Each person gets 409,50 litres/);
    assert.deepEqual(dater.events.find((event) => event.type === "turn").figures, ["88 days"]);
    // A turn whose lookups ran out says so.
    assert.equal(searcher.events.find((event) => event.type === "turn").ranOut, true);
  } finally {
    await other.close();
  }
  writeConfig();
});

test("the check round: the model compares its answer with what it found, and the first answer stands when the check gives none", async () => {
  const types = (events) => events.map((event) => event.type);
  const answerOf = (events) => events.filter((event) => event.type === "message" && event.message.role === "assistant").at(-1).message.content;
  const turnOf = (events) => events.find((event) => event.type === "turn");
  const ask = (base, model, content = "How long should I cool a burn?") => chatTurn(base, { messages: [{ role: "user", content }], model });
  const isCheck = (message) => message.role === "user" && message.content.startsWith("(Note from Arviro, not the user: check your answer");
  // By default only an answer that says something was not found is checked.
  const byDefault = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest" } });
  try {
    ollama.chats.length = 0;
    const found = await ask(byDefault.url, "checker");
    assert.equal(answerOf(found.events), "Cool a burn for ten minutes. Source: manuals/first-aid.md");
    assert.deepEqual(types(found.events), ["message", "tool", "toolResult", "message", "token", "draft", "note", "message", "tool", "toolResult", "message", "token", "message", "turn", "done"]);
    assert.equal(found.events.find((event) => event.type === "draft").message.content, "I could not find that in the library.");
    assert.match(found.events.find((event) => event.type === "note").text, /asked to check its answer/);
    assert.equal(turnOf(found.events).checked, true);
    assert.equal(turnOf(found.events).checkChanged, true);
    // The model saw its first answer and the request during the check, with the lookups of the check behind them...
    assert.equal(ollama.chats.length, 4);
    const lastRequest = ollama.chats[3].messages;
    assert.deepEqual(lastRequest.map((message) => message.role), ["system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool"]);
    assert.equal(lastRequest[4].content, "I could not find that in the library.");
    assert.ok(isCheck(lastRequest[5]));
    assert.match(lastRequest[5].content, /repeat your answer unchanged\. Write only the answer; do not mention this check\.\)$/, "the answer should start with the answer, not with a remark about the check");
    assert.ok(ollama.chats[2].tools, "the check may look things up");
    // ...and neither is kept in the conversation of the page: the lookups and the final answer are.
    const kept = found.events.filter((event) => event.type === "message").map((event) => event.message);
    assert.deepEqual(kept.map((message) => message.role), ["assistant", "tool", "assistant", "tool", "assistant"]);
    assert.ok(!kept.some((message) => message.content === "I could not find that in the library." || isCheck(message)));
    // An answer that does not say "not found" is not checked in this mode, and neither is a greeting.
    ollama.chats.length = 0;
    const right = await ask(byDefault.url, "checker-right");
    assert.equal(turnOf(right.events).checked, false);
    assert.equal(ollama.chats.length, 2);
  } finally {
    await byDefault.close();
  }
  const always = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "always" } });
  try {
    // Figures of the first answer that no lookup showed are named in the request of the check, after its own words.
    ollama.chats.length = 0;
    const counted = await ask(always.url, "counter", "How long should I cool a burn of a child of 12?");
    assert.equal(answerOf(counted.events), "Cool it for ten minutes (manuals/first-aid.md).");
    assert.match(counted.events.find((event) => event.type === "note").text, /asked to check its answer.* Numbers that no lookup showed were pointed out: 75 minutes, 68 °F\.$/);
    const request = ollama.chats.at(-1).messages.find(isCheck).content;
    assert.match(request, /do not mention this check\.\) \(Arviro compared the numbers in your answer with the passages you got: "75 minutes", "68 °F" stand in none of them and not in the question\. Look them up once more and give a number as a passage states it\. A number you worked out yourself from numbers in a passage can stay when you say that you worked it out; leave out a number that comes from neither\.\)$/);
    assert.deepEqual(turnOf(counted.events).figures, []);
    assert.equal(turnOf(counted.events).checkChanged, true);
    // A check that keeps writing the same word is set aside: the first answer stands.
    const looping = await ask(always.url, "repeat-checker");
    assert.equal(answerOf(looping.events), "Cool a burn for ten minutes (manuals/first-aid.md).");
    assert.deepEqual([turnOf(looping.events).checkSetAside, turnOf(looping.events).repeatStopped], [true, 1]);
    // The same answer again: checked, not changed.
    ollama.chats.length = 0;
    const right = await ask(always.url, "checker-right");
    assert.equal(ollama.chats.length, 3);
    assert.equal(turnOf(right.events).checked, true);
    assert.equal(turnOf(right.events).checkChanged, false);
    assert.equal(turnOf(right.events).checkSetAside, false);
    assert.equal(ollama.chats[2].think, undefined, "the check thinks as the chat does, unless chat.checkThink says otherwise");
    // A long "not found" and then a short answer: that is the correction, not a remark, so it is the answer.
    const corrected = await ask(always.url, "checker-long");
    assert.equal(answerOf(corrected.events), "Cool a burn for ten minutes. Source: manuals/first-aid.md");
    assert.equal(turnOf(corrected.events).checkSetAside, false);
    assert.equal(turnOf(corrected.events).checkChanged, true);
    assert.match(answerOf(right.events), /^Cool a burn under running water for ten minutes\./);
    // No answer from the check, or a remark instead of the answer: the first answer stands, and is written again.
    for (const model of ["checker-silent", "checker-remark"]) {
      const kept = await ask(always.url, model);
      assert.match(answerOf(kept.events), /^Cool a burn under running water for ten minutes\./, model);
      assert.equal(turnOf(kept.events).checkChanged, false, model);
      assert.equal(turnOf(kept.events).checkSetAside, true, model);
      assert.equal(turnOf(kept.events).checkAnswer, model === "checker-remark" ? "Nothing needs to change." : "", model);
      assert.ok(kept.events.some((event) => event.type === "note" && /the first answer stands/.test(event.text)), model);
      const after = kept.events.slice(kept.events.findLastIndex((event) => event.type === "retry"));
      assert.match(after.filter((event) => event.type === "token").map((event) => event.text).join(""), /^Cool a burn under running water/, model);
    }
    // An answer without any lookup has nothing to be checked against.
    ollama.chats.length = 0;
    const greeting = await chatTurn(always.url, { messages: [{ role: "user", content: "hi" }], model: "silent-check" });
    assert.equal(turnOf(greeting.events).checked, false);
  } finally {
    await always.close();
  }
  // The check round without thinking, while the first answer thinks as the model likes.
  const quiet = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "always", checkThink: false } });
  try {
    ollama.chats.length = 0;
    await ask(quiet.url, "checker-right");
    assert.deepEqual(ollama.chats.map((request) => request.think), [undefined, undefined, false]);
  } finally {
    await quiet.close();
  }
  // A model with thinking levels: the level goes to Ollama by name, and the check round can have its own.
  const levels = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "always", think: "xhigh", checkThink: "low" } });
  try {
    ollama.chats.length = 0;
    await ask(levels.url, "checker-right");
    assert.deepEqual(ollama.chats.map((request) => request.think), ["xhigh", "xhigh", "low"]);
  } finally {
    await levels.close();
  }
  // The check round with a thinking budget of its own, smaller than the chat's.
  const brief = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "always", checkThinkBudget: 10 } });
  try {
    ollama.chats.length = 0;
    const thinker = await ask(brief.url, "checker-thinker");
    assert.ok(thinker.events.some((event) => event.type === "note" && /stopped after 10 tokens \(chat\.checkThinkBudget\)/.test(event.text)));
    assert.equal(ollama.chats.length, 4);
    assert.equal(ollama.chats[3].think, false);
    assert.match(ollama.chats[3].messages.at(-1).content, /you have thought long enough/);
    assert.match(answerOf(thinker.events), /^Cool a burn under running water for ten minutes\./);
    assert.equal(turnOf(thinker.events).checkChanged, false);
    assert.equal(turnOf(thinker.events).thinkCut, true);
  } finally {
    await brief.close();
  }
  const off = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "off" } });
  try {
    ollama.chats.length = 0;
    const plain = await ask(off.url, "checker");
    assert.equal(answerOf(plain.events), "I could not find that in the library.");
    assert.equal(turnOf(plain.events).checked, false);
    assert.equal(ollama.chats.length, 2);
  } finally {
    await off.close();
  }
  writeConfig();
});

test("the writing step: a request to make something is gathered for first and written in a round of its own", async () => {
  const types = (events) => events.map((event) => event.type);
  const answerOf = (events) => events.filter((event) => event.type === "message" && event.message.role === "assistant").at(-1).message.content;
  const turnOf = (events) => events.find((event) => event.type === "turn");
  const notes = (events) => events.filter((event) => event.type === "note").map((event) => event.text);
  const lastNote = (request) => String(request.messages.at(-1).content).slice(0, 140);
  const ask = (base, model, content = "Make a page that shows how to cool a burn.") => chatTurn(base, { messages: [{ role: "user", content }], model });
  const writing = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", check: "always", write: "auto", writeThink: "low", writeNumPredict: 4096, maxRounds: 3 } });
  try {
    ollama.chats.length = 0;
    const made = await ask(writing.url, "maker");
    assert.equal(made.status, 200);
    assert.equal(answerOf(made.events), PAGE);
    assert.deepEqual(types(made.events), ["note", "message", "tool", "toolResult", "message", "token", "retry", "token", "token", "message", "turn", "done"], JSON.stringify(made.events));
    assert.match(notes(made.events)[0], /asks to make something.*\(chat\.write\)/);
    assert.equal(turnOf(made.events).made, true);
    assert.equal(turnOf(made.events).checked, false, "what was made is not written again by a check round");
    // Four requests: what kind of request, a lookup, "ready", and the write round.
    assert.equal(ollama.chats.length, 4);
    const [sort, gather, ready, write] = ollama.chats;
    assert.match(lastNote(sort), /^\(Note from Arviro, not the user: do not answer yet and do not call a tool/);
    assert.equal(sort.think, false);
    assert.equal(sort.options.num_predict, 16);
    assert.deepEqual(sort.tools, gather.tools, "the same request as the round that follows, with a note behind it");
    assert.deepEqual(sort.messages.slice(0, -1), gather.messages.slice(0, -1));
    assert.match(lastNote(gather), /^\(Note from Arviro, not the user: the user asks you to make something\. Do not write it yet/);
    assert.equal(gather.think, undefined, "the gather rounds think as the chat does");
    assert.equal(gather.options.num_predict, 8192);
    assert.deepEqual(ready.messages.slice(-2).map((message) => message.role), ["tool", "user"]);
    assert.match(lastNote(ready), /the user asks you to make something/);
    assert.match(lastNote(write), /^\(Note from Arviro, not the user: now make what the user asked for/);
    assert.equal(write.tools, undefined, "the write round has no tools");
    assert.equal(write.think, "low");
    assert.equal(write.options.num_predict, 4096);
    assert.ok(!write.messages.some((message) => message.content === "READY"), "the word that ended the lookups is not part of the conversation");
    // The page keeps the lookups and the result; no note and no "READY".
    const kept = made.events.filter((event) => event.type === "message").map((event) => event.message);
    assert.deepEqual(kept.map((message) => message.role), ["assistant", "tool", "assistant"]);
    assert.ok(!kept.some((message) => /Note from Arviro|^READY$/.test(message.content)));
    // The source check reads the text around the code: a label inside the code names no source.
    assert.deepEqual(turnOf(made.events).unverified, []);
    assert.deepEqual(checkCitations(PAGE, createLedger()).length, checkCitations(outsideCode(PAGE), createLedger()).length + 1, "the whole text would have named the label in the code");

    // A question stays a question: one short round more, then the turn as it was, check round included.
    ollama.chats.length = 0;
    const asked = await ask(writing.url, "checker-right", "How long should I cool a burn?");
    assert.equal(turnOf(asked.events).made, false);
    assert.equal(turnOf(asked.events).checked, true);
    assert.equal(ollama.chats.length, 4, "sort, search, answer, check");
    assert.ok(!ollama.chats.slice(1).some((request) => request.messages.some((message) => /make something|do not answer yet/.test(String(message.content)))));
    assert.deepEqual(notes(asked.events).filter((text) => /chat\.write/.test(text)), []);
    // When the round that sorts the request fails, the turn goes on as an ordinary one.
    const unsorted = await ask(writing.url, "unsorted", "How long should I cool a burn?");
    assert.equal(unsorted.status, 200);
    assert.equal(turnOf(unsorted.events).made, false);
    assert.match(answerOf(unsorted.events), /^Based on the library: /);

    // A model that writes the result in a gather round has written it: no write round follows.
    ollama.chats.length = 0;
    const eager = await ask(writing.url, "maker-eager");
    assert.equal(answerOf(eager.events), PAGE);
    assert.equal(ollama.chats.length, 3);
    assert.equal(turnOf(eager.events).made, true);
    assert.equal(turnOf(eager.events).checked, false);
    assert.ok(!types(eager.events).includes("retry"));

    // A model that goes on searching writes when its lookups are used up (chat.maxRounds).
    ollama.chats.length = 0;
    const searcher = await ask(writing.url, "maker-searcher");
    assert.equal(answerOf(searcher.events), PAGE);
    assert.equal(ollama.chats.length, 5, "sort, three lookups, write");
    assert.match(lastNote(ollama.chats[4]), /now make what the user asked for/);
    assert.equal(ollama.chats[4].tools, undefined);

    // A write round that gives nothing while it thinks is asked once more, without thinking.
    ollama.chats.length = 0;
    const silent = await ask(writing.url, "maker-silent");
    assert.equal(answerOf(silent.events), PAGE);
    assert.ok(notes(silent.events).some((text) => /write round gave no result/.test(text)));
    assert.deepEqual(ollama.chats.slice(-2).map((request) => [request.think, lastNote(request).includes("now make what the user asked for")]), [["low", true], [false, true]]);

    // A turn that was to make something and ends with "not found" is checked like any answer; what the check makes stands.
    ollama.chats.length = 0;
    const none = await ask(writing.url, "maker-none");
    assert.equal(answerOf(none.events), PAGE);
    assert.equal(none.events.find((event) => event.type === "draft").message.content, "I could not find that in the library.");
    assert.deepEqual([turnOf(none.events).made, turnOf(none.events).checked, turnOf(none.events).checkChanged], [true, true, true]);
    assert.equal(ollama.chats.length, 6, "sort, lookup, ready, write, and two rounds of the check");
    assert.ok(ollama.chats[4].tools, "the check may look things up");
    assert.match(lastNote(ollama.chats[4]), /check your answer before it goes out/);
    assert.deepEqual(turnOf(none.events).unverified, [], "the source check still reads the text around the code");

    // A result that runs out of room says so, with the setting that decides it.
    const long = await ask(writing.url, "maker-long");
    assert.match(answerOf(long.events), /\[The answer was cut off at chat\.writeNumPredict tokens\.\]$/);
  } finally {
    await writing.close();
  }
  // Thinking in the write round has its own budget; past it the model writes without thinking.
  const brief = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest", write: "auto", writeThinkBudget: 10 } });
  try {
    ollama.chats.length = 0;
    const thinker = await ask(brief.url, "maker-thinker");
    assert.equal(answerOf(thinker.events), PAGE);
    assert.ok(notes(thinker.events).some((text) => /stopped after 10 tokens \(chat\.writeThinkBudget\)/.test(text)));
    assert.equal(turnOf(thinker.events).thinkCut, true);
    assert.deepEqual(ollama.chats.slice(-2).map((request) => request.think), [undefined, false]);
    assert.equal(ollama.chats.at(-1).options.num_predict, 8192, "unset, the write round has the room of chat.numPredict");
  } finally {
    await brief.close();
  }
  // Off by default: no round that sorts the request, and a request to make something is a turn like any other.
  const off = await startServer({}, { chat: { url: ollama.url(), model: "chatty:latest" } });
  try {
    ollama.chats.length = 0;
    const plain = await ask(off.url, "chatty:latest");
    assert.equal(turnOf(plain.events).made, false);
    assert.equal(ollama.chats.length, 2);
    // The source check leaves code out for any answer: a page written without the writing step gets no warning for a label in its code.
    const page = await ask(off.url, "maker-eager");
    assert.equal(answerOf(page.events), PAGE);
    assert.equal(turnOf(page.events).made, false);
    assert.deepEqual(turnOf(page.events).unverified, []);
  } finally {
    await off.close();
  }
  assert.throws(() => normalizeConfig({ chat: { write: "always" } }), /chat\.write must be "off" or "auto"/);
  assert.throws(() => normalizeConfig({ chat: { writeNumPredict: 10 } }), /chat\.writeNumPredict/);
  assert.throws(() => normalizeConfig({ chat: { writeThinkBudget: -1 } }), /chat\.writeThinkBudget/);
  const defaults = normalizeConfig({ chat: { thinkBudget: 500, numPredict: 2048 } }).chat;
  assert.deepEqual([defaults.write, defaults.writeThink, defaults.writeThinkBudget, defaults.writeNumPredict], ["off", null, 500, 2048]);
  writeConfig();
});

/** The first line of the one saved file in a folder of eval answers. */
function checkedLines0(folder) {
  return JSON.parse(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), "utf8").split("\n")[0]);
}

test("arviro eval asks each model the questions through the chat and measures the answers", async () => {
  writeConfig({ chat: { url: ollama.url(), maxRounds: 2 } });
  const questions = path.join(fixture.root, "eval-questions.json");
  fs.writeFileSync(questions, JSON.stringify({ questions: [
    { question: "How long should I cool a burn?", source: "library", facts: [["based on the library"], ["ten minutes"]] },
    { question: "How long should I cool a burn, please?", source: "wikipedia" },
  ] }));
  const saveTo = path.join(fixture.root, "eval-out");
  const cli = fileURLToPath(new URL("../bin/arviro.js", import.meta.url));
  ollama.unloads.length = 0;
  const { code, stdout, stderr } = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath, "--model", "chatty:latest,citer,rescuer", "--save", saveTo], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(code, 0, stderr);
  assert.deepEqual(ollama.unloads, [{ model: "chatty:latest", keep_alive: 0 }, { model: "citer", keep_alive: 0 }], "a model is unloaded before the next one starts");
  assert.match(stdout, /\nchatty:latest\n +1\. .*searched library +facts 1\/2 \(missing: ten minutes\)/);
  assert.match(stdout, /\n +2\. .*searched library +WRONG SOURCE/);
  assert.match(stdout, /\nciter\n +1\. .*MADE-UP SOURCE: manuals\/made-up\.md; Imaginary Guide \(library\)/);
  assert.match(stdout, /\nrescuer\n +1\. .*second try/);
  assert.match(stdout, /\nmodel +questions +answered +facts +searched +right source/);
  assert.match(stdout, /\nciter +2 +2 +0% +100% +50% +0% +- +0 +4 +0 +0 +1 +0 +0 +0 +0 /);
  assert.match(stdout, /\nrescuer +2 +2 +50% +100% +50% +0% +- +0 +0 +0 +0 +1 +0 +2 +0 +0 /);
  const files = fs.readdirSync(saveTo).sort();
  assert.equal(files.length, 3);
  const lines = fs.readFileSync(path.join(saveTo, files.find((name) => name.endsWith("-citer.jsonl"))), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[0].summary.madeUpSources, 4);
  assert.match(lines[1].answer, /Imaginary Guide/);
  assert.deepEqual(lines[1].searched, ["library"]);
  assert.deepEqual(lines[1].searches, [{ source: "library", query: "How long should I cool a burn?" }], "the saved answers keep the search words");
  assert.deepEqual(lines[1].documentsSeen[0], { source: "library", path: "manuals/first-aid.md", title: "First aid at home" }, "and what the searches showed");
  // Several runs: a line per question for each run, the mean and the range in the table, a file per run.
  // "garbler-eval" writes an unreadable tool call the first time only, so the two runs differ.
  const saveRuns = path.join(fixture.root, "eval-runs");
  ollama.unloads.length = 0;
  const several = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath, "--model", "garbler-eval", "--runs", "2", "--save", saveRuns], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(several.code, 0, several.stderr);
  assert.deepEqual(ollama.unloads, [{ model: "garbler-eval", keep_alive: 0 }], "each run starts from a fresh load");
  assert.match(several.stdout, /\ngarbler-eval \(run 1 of 2\)\n +1\. .*searched library .* asked again +How long/);
  assert.match(several.stdout, /\ngarbler-eval \(run 2 of 2\)\n +1\. .*searched library +facts 0\/2 \([^)]*\) +How long/);
  assert.match(several.stdout, /\nmodel +runs +questions +answered/);
  assert.match(several.stdout, /\ngarbler-eval +2 +2 +2 .* 0\.5 \(0-1\) +\d/);
  assert.deepEqual(fs.readdirSync(saveRuns).map((name) => name.replace(/^.*-garbler/, "garbler")).sort(), ["garbler-eval-run1.jsonl", "garbler-eval-run2.jsonl"]);
  const wrong = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath, "--model", "chatty:latest", "--runs", "0"], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stderr: err }));
  });
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /--runs is a whole number from 1 to 20/);
  // --places: where the passage with the answer comes in a search; no model is asked.
  ollama.chats.length = 0;
  const places = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath, "--places"], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(places.code, 2);
  assert.match(places.stderr, /No question has a "place"/);
  const placed = path.join(fixture.root, "eval-places.json");
  fs.writeFileSync(placed, JSON.stringify([{ question: "How long should I cool a burn?", words: ["bandages"], place: { source: "library", path: "manuals/first-aid.md", line: 9 } }]));
  const measured = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", placed, "--config", configPath, "--places"], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(measured.code, 0, measured.stderr);
  assert.match(measured.stdout, /^ {2}1\. {2}screen 1 +source 1\*? \(words 1\/1, meaning -\/0\) +document 1\*? of 1 \(words 1\/1, meaning -\/0, \d+ chars\) +How long should I cool a burn\?\n {6}screen 1 .* other words: bandages\n\n1 question with a place\n/);
  assert.match(measured.stdout, /\nthe question's words +1 +1 +1 +1 +0 +0 +1\nany of the wordings +1 +1 +1 +1 +0 +0 +1\nplaces: .*-places\.jsonl\n$/);
  const placesFile = measured.stdout.trim().split("\n").at(-1).slice("places: ".length);
  const placesLines = fs.readFileSync(placesFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(placesLines[0].places.questions, 1);
  assert.deepEqual(placesLines.slice(1).map((line) => [line.number, line.wordingNumber, line.shown, line.document.rank]), [[1, 0, 1, 1], [1, 1, 1, 1]]);
  // With the saved answers of a run: the searches the model made, asked again.
  const replayedRun = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", placed, "--config", configPath, "--places", "--replay", path.join(saveTo, fs.readdirSync(saveTo)[0]), "--save", path.join(fixture.root, "eval-places")], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(replayedRun.code, 0, replayedRun.stderr);
  assert.match(replayedRun.stdout, /\nthe searches of the saved answers, asked again:\n {2}1\. {2}1 answer, 1 searches \(0 inside a document, 0 empty\): the place among the results in 1, among the results or the other places in 1 {2}How long/);
  assert.match(replayedRun.stdout, /\nreplayed: 1 saved answers with 1 searches; the place was among the results of a search in 1, /);
  assert.match(replayedRun.stdout, /\n {2}\(the searches are asked of the index and the program as they are now/);
  const replayLine = fs.readFileSync(replayedRun.stdout.trim().split("\n").at(-1).slice("places: ".length), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.replay);
  assert.match(replayLine.file, /chatty_latest\.jsonl$/);
  assert.equal(replayLine.shown, 1);
  assert.equal(ollama.chats.length, 0);
  // The check round (chat.check, by default after a "not found" answer): the line and the table show what it changed.
  const checkedRun = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath, "--model", "checker", "--save", path.join(fixture.root, "eval-check")], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(checkedRun.code, 0, checkedRun.stderr);
  assert.match(checkedRun.stdout, /\n +1\. .*facts 1\/2 \(missing: based on the library\) +check changed the answer \(facts before: 0\/2\)/);
  assert.match(checkedRun.stdout, /seconds +checked +check changed +check set aside +facts before check\n/);
  assert.match(checkedRun.stdout, /\nsettings: check not-found; thinking as the model likes, at most 4000 tokens\n/);
  assert.deepEqual(checkedLines0(path.join(fixture.root, "eval-check")).settings, { check: "not-found", think: null, thinkBudget: 4000, checkThink: null, checkThinkBudget: 4000, numPredict: 8192, maxRounds: 2 });
  assert.match(checkedRun.stdout, /\nchecker +2 +2 +50% .* 2 +2 +0 +0%\n/);
  const checkedLines = fs.readFileSync(path.join(fixture.root, "eval-check", fs.readdirSync(path.join(fixture.root, "eval-check"))[0]), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(checkedLines[1].firstAnswer, "I could not find that in the library.");
  assert.equal(checkedLines[1].answer, "Cool a burn for ten minutes. Source: manuals/first-aid.md");
  // A request to make something (expect "make"), with the writing step on: the line says whether the result is whole.
  writeConfig({ chat: { url: ollama.url(), maxRounds: 2, write: "auto", writeThink: false } });
  const makeQuestions = path.join(fixture.root, "eval-make.json");
  fs.writeFileSync(makeQuestions, JSON.stringify([{ question: "Make a page that shows how to cool a burn.", source: "library", expect: "make", facts: [["ten minutes"]] }]));
  const madeRun = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", makeQuestions, "--config", configPath, "--model", "maker,maker-long", "--save", path.join(fixture.root, "eval-make")], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stdout: out, stderr: err }));
  });
  assert.equal(madeRun.code, 0, madeRun.stderr);
  assert.match(madeRun.stdout, /\nmaker\n +1\. .*searched library +facts 1\/1 +write step +Make a page/);
  assert.match(madeRun.stdout, /\nmaker-long\n +1\. .*write step +NOT WHOLE: code block not closed +Make a page/);
  assert.match(madeRun.stdout, /seconds +write step +made whole\n/);
  assert.match(madeRun.stdout, /\nmaker +1 +1 +100% .* 1 +100%\n/);
  assert.match(madeRun.stdout, /\nmaker-long +1 +1 +100% .* 1 +0%\n/);
  assert.match(madeRun.stdout, /\nsettings: check not-found; thinking as the model likes, at most 4000 tokens; write auto, thinking in the write round off, at most 4000 tokens\n/);
  // Without a model there is nothing to ask.
  writeConfig({ chat: { url: ollama.url(), maxRounds: 2 } });
  const none = await new Promise((resolve) => {
    execFile(process.execPath, [cli, "eval", questions, "--config", configPath], { timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, stderr: err }));
  });
  assert.equal(none.code, 2);
  assert.match(none.stderr, /Name the model\(s\) to ask/);
  writeConfig();
});

test("the assistant's name is a setting, not the product name", () => {
  assert.equal(fillAssistantName("You are {{assistantName}}.", "Bieb"), "You are Bieb.");
  assert.equal(fillAssistantName("{{assistantName}} and {{assistantName}}", "$&"), "$& and $&", "the name is plain text");
  assert.equal(loadConfig(configPath).chat.assistantName, "the assistant");
  assert.equal(normalizeConfig({ chat: { assistantName: "  Bieb  " } }).chat.assistantName, "Bieb");
  for (const language of ["en", "nl"]) {
    const prompt = fs.readFileSync(fileURLToPath(new URL(`../examples/system-prompt.${language}.md`, import.meta.url)), "utf8");
    assert.match(prompt, /\{\{assistantName\}\}/);
    assert.doesNotMatch(prompt.split("\n")[0], /Arviro/, "the first line names the assistant, not the software");
  }
});

test("environment checks give platform advice", async () => {
  const config = loadConfig(configPath);
  const arviro = createArviro(config, {});
  try {
    const unreachable = await checkEnvironment({ ...config, embedding: { provider: "ollama", url: "http://127.0.0.1:1", model: "m", dimensions: 1 } }, arviro.status(), { platform: "linux", nodeVersion: "v20.1.0" });
    assert.equal(unreachable.find((check) => check.id === "ollama").ok, false);
    assert.match(unreachable.find((check) => check.id === "ollama").advice.command, /install\.sh/);
    assert.equal(unreachable.find((check) => check.id === "node").ok, false);
  } finally {
    arviro.close();
  }
  assert.equal(adviceFor("pdftotext", "win32").url.includes("poppler-windows"), true);
  assert.equal(adviceFor("osmium", "darwin").command, "brew install osmium-tool");
  assert.equal(adviceFor("unknown"), null);
  assert.equal(hasModel(["qwen3-embedding:0.6b"], "qwen3-embedding:0.6b"), true);
  assert.equal(hasModel(["nomic:latest"], "nomic"), true);
  assert.equal(hasModel(["other"], "nomic"), false);
});

test("the configuration file helpers keep unknown settings and validate input", () => {
  const raw = { dataDir: "~/data", custom: { keep: true } };
  setDocumentSource(raw, { id: "docs", path: "~/Docs", description: "", private: false });
  assert.deepEqual(raw.sources.docs, { path: "~/Docs", description: "Documents in ~/Docs" });
  setDocumentSource(raw, { id: "docs", path: "~/Docs", description: "Mine", private: true });
  assert.equal(raw.sources.docs.private, true);
  assert.throws(() => setDocumentSource(raw, { id: "maps", path: "x" }), /reserved/);
  addZimDownload(raw, "wikivoyage_nl_all_maxi", { defaultZimDir: "~/zim" });
  addZimDownload(raw, "wikivoyage_nl_all_maxi", { defaultZimDir: "~/other" });
  assert.deepEqual(raw.library.downloads, [{ zim: "wikivoyage_nl_all_maxi" }]);
  assert.equal(raw.kiwix.zimDir, "~/zim");
  addMapDownload(raw, { id: "be", url: "https://example.org/europe/belgium-latest.osm.pbf" }, { defaultMapsDir: "~/maps" });
  assert.equal(raw.maps.regions.be, "~/maps/belgium-latest.osm.pbf");
  addMapDownload(raw, { id: "be", url: "https://mirror.example/belgium-latest.osm.pbf" }, { defaultMapsDir: "~/maps" });
  assert.equal(raw.library.downloads.length, 2);
  assert.equal(raw.library.downloads[1].url, "https://mirror.example/belgium-latest.osm.pbf");
  removeDownload(raw, "be", { regionFileExists: () => true });
  assert.equal(raw.maps.regions.be, "~/maps/belgium-latest.osm.pbf", "a region with a file stays");
  assert.throws(() => removeDownload(raw, "be"), /not in the download list/);
  assert.equal(raw.custom.keep, true);
  assert.equal(homeRelative("/home/someone/Docs", "/home/someone"), "~/Docs");
  assert.equal(homeRelative("/srv/docs", "/home/someone"), "/srv/docs");

  const file = path.join(fixture.root, "written.json");
  const config = writeRawConfig(file, raw);
  assert.equal(config.sources.docs.private, true);
  assert.deepEqual(readRawConfig(file).custom, { keep: true });
  assert.deepEqual(readRawConfig(path.join(fixture.root, "absent.json")), {});
  fs.writeFileSync(file, "{broken");
  assert.throws(() => readRawConfig(file), /not valid JSON/);
  assert.throws(() => writeRawConfig(file, { sources: { "Bad Id": { path: "x" } } }), /Invalid source id/);
});

test("the server starts without a configuration file", () => {
  const config = loadConfig(path.join(fixture.root, "absent", "config.json"), { allowMissing: true });
  assert.equal(config.missing, true);
  assert.deepEqual(config.sources, {});
  assert.throws(() => loadConfig(path.join(fixture.root, "absent", "config.json")), /No configuration file/);
});
