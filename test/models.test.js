import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createArviro } from "../src/arviro.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { checkModels, describeModel, formatModels, registryPath } from "../src/models.js";
import { fixtureConfig, makeFixture } from "./helpers.js";

const fixture = makeFixture();
const cli = fileURLToPath(new URL("../bin/arviro.js", import.meta.url));
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const digest = (seed) => sha256(`digest of ${seed}`);

// What the registry has: a single manifest is known by the hash of its bytes, a list names one manifest per runner.
const single = (seed) => JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json", layers: [{ digest: `sha256:${digest(seed)}` }] });
const list = (...seeds) => JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.ollama.manifest.list.v2+json", manifests: seeds.map((seed) => ({ digest: `sha256:${digest(seed)}` })) });
const MANIFESTS = {
  "library/embedder/manifests/small": single("embedder"),
  "library/talker/manifests/latest": list("talker gguf", "talker mlx"),
  "library/old-talker/manifests/7b": list("old-talker gguf v2", "old-talker mlx v2"),
  "library/old-embedder/manifests/latest": single("old-embedder v2"),
  "someone/tuned/manifests/v1": single("tuned"),
  "library/broken/manifests/latest": "{ not json",
  "library/odd/manifests/latest": JSON.stringify({ hello: "world" }),
  "library/huge/manifests/latest": JSON.stringify({ layers: [], padding: "x".repeat(9 * 1024 * 1024) }),
};
const MODELS = [
  { name: "embedder:small", digest: sha256(MANIFESTS["library/embedder/manifests/small"]) },
  { name: "talker:latest", digest: digest("talker mlx") },
  { name: "old-talker:7b", digest: digest("old-talker mlx v1") },
  { name: "old-embedder:latest", digest: sha256(single("old-embedder v1")) },
  { name: "someone/tuned:v1", digest: `sha256:${sha256(MANIFESTS["someone/tuned/manifests/v1"])}` },
  { name: "home-made:latest", digest: digest("home-made") },
  { name: "hf.co/someone/weights:Q4", digest: digest("weights") },
  { name: "no-digest:latest" },
  { name: "in-the-cloud:cloud", digest: digest("cloud"), remote_host: "https://ollama.com", remote_model: "in-the-cloud" },
  { name: "down:latest", digest: digest("down") },
  { name: "broken:latest", digest: digest("broken") },
  { name: "odd:latest", digest: digest("odd") },
  { name: "huge:latest", digest: digest("huge") },
];

/** One server that stands in for Ollama (/api/tags) and for Ollama's registry (/v2/...). */
function startFake(models = MODELS) {
  const requests = [];
  const node = http.createServer((req, res) => {
    requests.push({ url: req.url, accept: req.headers.accept, agent: req.headers["user-agent"] });
    if (req.url === "/api/tags") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ models })); }
    const target = req.url.startsWith("/v2/") ? req.url.slice(4) : null;
    if (target === "library/down/manifests/latest") { res.writeHead(503); return res.end("busy"); }
    if (target && MANIFESTS[target]) { res.writeHead(200, { "content-type": "application/json" }); return res.end(MANIFESTS[target]); }
    res.writeHead(404, { "content-type": "application/json" });
    return res.end(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN" }] }));
  });
  return {
    node, requests,
    start: () => new Promise((resolve) => node.listen(0, "127.0.0.1", resolve)),
    get url() { return `http://127.0.0.1:${node.address().port}`; },
    close: () => { node.close(); node.closeAllConnections(); },
  };
}

const fake = startFake();
const other = startFake([{ name: "talker:latest", digest: digest("talker gguf") }]);
before(async () => { await fake.start(); await other.start(); });
after(() => { fake.close(); other.close(); fixture.cleanup(); });

const makeConfig = (overrides = {}) => fixtureConfig(fixture, {
  embedding: { provider: "ollama", url: fake.url, model: "embedder:small", dimensions: 4 },
  chat: { model: "talker" },
  library: { ollamaRegistry: fake.url },
  ...overrides,
});
const verdicts = (rows) => Object.fromEntries(rows.map((row) => [row.name || row.url, row.verdict]));

test("registryPath: where a model is in Ollama's registry, and which names it cannot have", () => {
  assert.equal(registryPath("talker"), "library/talker/manifests/latest");
  assert.equal(registryPath("talker:7b-q4_K_M"), "library/talker/manifests/7b-q4_K_M");
  assert.equal(registryPath("someone/tuned:v1"), "someone/tuned/manifests/v1");
  assert.equal(registryPath("registry.ollama.ai/library/talker:7b"), "library/talker/manifests/7b");
  for (const name of ["hf.co/someone/weights:Q4", "localhost:5000/talker", "two words", "../talker:1", "talker:../x", "a/b/c/d", "", "talker:", "/talker", "talker?x=1", `${"a".repeat(200)}:1`]) {
    assert.equal(registryPath(name), null, name);
  }
});

test("checkModels: up to date, newer, made here, from elsewhere, and what cannot be told", async () => {
  fake.requests.length = 0;
  const rows = await checkModels(makeConfig());
  assert.deepEqual(verdicts(rows), {
    "embedder:small": "current",
    "talker:latest": "current",
    "old-talker:7b": "newer",
    "old-embedder:latest": "newer",
    "someone/tuned:v1": "current",
    "home-made:latest": "local",
    "hf.co/someone/weights:Q4": "elsewhere",
    "no-digest:latest": "unknown",
    "down:latest": "error",
    "broken:latest": "error",
    "odd:latest": "error",
    "huge:latest": "error",
  });
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.deepEqual(byName["embedder:small"].uses, ["embedding"]);
  assert.deepEqual(byName["talker:latest"].uses, ["chat"], "chat.model without a tag is the latest");
  assert.deepEqual(byName["old-talker:7b"].uses, []);
  assert.match(byName["down:latest"].error, /registry answered 503/);
  assert.match(byName["broken:latest"].error, /not JSON/);
  assert.match(byName["odd:latest"].error, /not a manifest/);
  assert.match(byName["huge:latest"].error, /too large/);

  // The registry is asked about models it can have and that Ollama gives a version of, and about nothing else.
  const asked = fake.requests.filter((request) => request.url.startsWith("/v2/")).map((request) => request.url);
  assert.ok(asked.includes("/v2/library/talker/manifests/latest"));
  assert.ok(asked.includes("/v2/someone/tuned/manifests/v1"));
  assert.ok(asked.includes("/v2/library/home-made/manifests/latest"));
  assert.ok(!asked.some((url) => /weights|no-digest|in-the-cloud/.test(url)), asked.join("\n"));
  const request = fake.requests.find((entry) => entry.url.startsWith("/v2/"));
  assert.match(request.accept, /application\/vnd\.ollama\.manifest\.list\.v2\+json/);
  assert.match(request.accept, /application\/vnd\.docker\.distribution\.manifest\.v2\+json/);
  assert.match(request.agent, /^arviro-library /);
  assert.ok(!fake.requests.some((entry) => entry.url === "/api/pull"), "nothing is pulled");
});

test("checkModels: switched off, no Ollama in use, an Ollama that is down, and a second Ollama for the chat", async () => {
  fake.requests.length = 0;
  assert.deepEqual(await checkModels(makeConfig({ library: { ollamaRegistry: false } })), []);
  assert.deepEqual(await checkModels(makeConfig({ embedding: { provider: "none" }, chat: {} })), []);
  assert.equal(fake.requests.length, 0, "no request at all");

  const down = await checkModels(makeConfig({ embedding: { provider: "ollama", url: "http://127.0.0.1:1", model: "embedder:small", dimensions: 4 } }));
  assert.deepEqual(down, [{ url: "http://127.0.0.1:1", verdict: "unreachable" }]);
  assert.match(formatModels(down), /Ollama is not reachable at http:\/\/127\.0\.0\.1:1; its models are not checked/);

  // The chat has its own Ollama: its models are listed too, and a model counts as the chat model only there.
  const two = await checkModels(makeConfig({ chat: { model: "talker", url: other.url } }));
  const talkers = two.filter((row) => row.name === "talker:latest");
  assert.deepEqual(talkers.map((row) => [row.url, row.uses, row.verdict]), [[fake.url, [], "current"], [other.url, ["chat"], "current"]]);
  assert.ok(formatModels(two).includes(`(${other.url})`), "with two Ollamas each line says which one");
  assert.ok(!formatModels(await checkModels(makeConfig())).includes(`(${fake.url})`));

  // Without an embedding provider the chat's Ollama is still looked at.
  const chatOnly = await checkModels(makeConfig({ embedding: { provider: "none" }, chat: { model: "talker", url: other.url } }));
  assert.deepEqual(verdicts(chatOnly), { "talker:latest": "current" });

  // A registry that is not there gives an error per model, not a failure.
  const lost = await checkModels(makeConfig({ library: { ollamaRegistry: "http://127.0.0.1:1" }, chat: { model: "talker", url: other.url }, embedding: { provider: "none" } }));
  assert.deepEqual(verdicts(lost), { "talker:latest": "error" });
  assert.equal(lost[0].error, "the registry is not reachable");

  // Without a network the registry is tried once, not once per model; a listing that is not one is no model.
  let asked = 0;
  const offline = async (url) => {
    if (String(url).endsWith("/api/tags")) return Response.json({ models: [{ name: "one:latest", digest: digest("one") }, { name: "two:latest", digest: digest("two") }, { digest: digest("nameless") }, "three", null] });
    asked += 1;
    throw new TypeError("fetch failed");
  };
  const none = await checkModels(makeConfig(), { fetchImpl: offline });
  assert.deepEqual(none.map((row) => [row.name, row.verdict, row.error]), [["one:latest", "error", "the registry is not reachable"], ["two:latest", "error", "the registry is not reachable"]]);
  assert.equal(asked, 1);
  assert.deepEqual(await checkModels(makeConfig(), { fetchImpl: async () => Response.json({ models: "none" }) }), []);
});

test("describeModel and formatModels: what the owner reads", () => {
  assert.equal(formatModels([]), "");
  const text = formatModels([
    { url: "u", name: "embedder:small", uses: ["embedding"], verdict: "newer" },
    { url: "u", name: "talker:latest", uses: ["chat"], verdict: "newer" },
    { url: "u", name: "spare:latest", uses: [], verdict: "newer" },
    { url: "u", name: "home-made:latest", uses: ["chat"], verdict: "local" },
    { url: "u", name: "fine:latest", uses: [], verdict: "current" },
  ]);
  const lines = text.split("\n");
  assert.equal(lines[0], "Models in Ollama:");
  assert.match(lines[1], /^embedder:small +embedding model; NEWER at Ollama; get it with: ollama pull embedder:small; then run: arviro index --full/);
  assert.match(lines[2], /^talker:latest +chat model; NEWER at Ollama; get it with: ollama pull talker:latest; `arviro eval` shows whether its answers changed$/);
  assert.match(lines[3], /^spare:latest +NEWER at Ollama; get it with: ollama pull spare:latest$/);
  assert.match(lines[4], /^home-made:latest +chat model; not in Ollama's library; a model made here with `ollama create` changes only when it is made again/);
  assert.match(lines[5], /^fine:latest +up to date$/);
  assert.equal(describeModel({ name: "x", uses: [], verdict: "elsewhere" }), "from another server; not checked");
  assert.equal(describeModel({ name: "x", uses: [], verdict: "unknown" }), "cannot tell: Ollama gives no version of it");
  assert.equal(describeModel({ name: "x", uses: [], verdict: "error", error: "the registry answered 503" }), "ERROR: the registry answered 503");
});

test("library.ollamaRegistry: the default, another address, switched off, and a wrong value", () => {
  assert.equal(fixtureConfig(fixture).library.ollamaRegistry, "https://registry.ollama.ai");
  assert.equal(fixtureConfig(fixture, { library: { ollamaRegistry: "http://127.0.0.1:5000/" } }).library.ollamaRegistry, "http://127.0.0.1:5000");
  assert.equal(fixtureConfig(fixture, { library: { ollamaRegistry: false } }).library.ollamaRegistry, null);
  assert.throws(() => fixtureConfig(fixture, { library: { ollamaRegistry: "ftp://example.org" } }), ConfigError);
  assert.throws(() => fixtureConfig(fixture, { library: { ollamaRegistry: "nowhere" } }), ConfigError);
});

test("the command line: library check and update say what Ollama's library has, and pull nothing", async () => {
  const configPath = path.join(fixture.root, "models-config.json");
  const write = (library) => fs.writeFileSync(configPath, JSON.stringify({
    dataDir: path.join(fixture.root, "data"),
    sources: { library: { path: fixture.library } },
    kiwix: { zimDir: fixture.zimDir },
    embedding: { provider: "none" },
    chat: { model: "talker", url: other.url },
    tools: { osmium: false, pdftotext: false, kiwixServe: false },
    library,
  }));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args, "--config", configPath], { timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  write({ ollamaRegistry: fake.url });
  other.requests.length = 0;
  for (const action of ["check", "update"]) {
    const result = await run("library", action);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\nModels in Ollama:\ntalker:latest +chat model; up to date\n/, result.stdout);
  }
  assert.ok(!other.requests.some((request) => request.url === "/api/pull"));

  // A check of named items is about those items only; status and verify never ask.
  for (const args of [["status"], ["verify"]]) {
    const result = await run("library", ...args);
    assert.doesNotMatch(result.stdout, /Models in Ollama/, args.join(" "));
  }
  write({ ollamaRegistry: false });
  assert.doesNotMatch((await run("library", "check")).stdout, /Models in Ollama/);
});

test("the admin page: the library check and update jobs add a line per model to their log", async () => {
  const configPath = path.join(fixture.root, "models-admin-config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    dataDir: path.join(fixture.root, "models-admin-data"),
    sources: { library: { path: fixture.library } },
    kiwix: { zimDir: fixture.zimDir },
    embedding: { provider: "none" },
    chat: { model: "old-talker:7b", url: fake.url },
    server: { port: 0 },
    tools: { osmium: false, pdftotext: false, kiwixServe: false },
    library: { ollamaRegistry: fake.url, downloads: [] },
  }));
  const server = await startHttpServer(createArviro(loadConfig(configPath), {}), { guard: createGuard(), version: "9.9.9", admin: { platform: "darwin" } });
  try {
    const api = async (method, body) => (await fetch(`${server.url}/admin/api/jobs`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })).json();
    const finish = async () => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const { job } = await api("GET");
        if (job.status !== "running") return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("the job did not finish");
    };
    fake.requests.length = 0;
    for (const job of ["library-check", "library-update"]) {
      await api("POST", { job });
      const done = await finish();
      assert.equal(done.status, "done", done.error);
      const lines = done.lines.join("\n");
      assert.match(lines, /model old-talker:7b: chat model; NEWER at Ollama; get it with: ollama pull old-talker:7b/, lines);
      assert.match(lines, /model talker:latest: up to date/, lines);
      assert.match(lines, /model home-made:latest: not in Ollama's library/, lines);
    }
    assert.ok(!fake.requests.some((request) => request.url === "/api/pull"), "the jobs pull nothing");
  } finally {
    await server.close();
  }
});
