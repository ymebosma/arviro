import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createArviro } from "../src/arviro.js";
import { loadConfig, normalizeConfig } from "../src/config.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { createSearxng, findPython, installSearxng, locateProgram, SEARXNG_COMMIT, searxngInstalled, searxngPaths, searxngSettings } from "../src/searxng.js";
import { checkEnvironment } from "../src/setup.js";
import { ServiceError } from "../src/text.js";
import { createWeb } from "../src/web.js";
import { fixtureConfig, makeFixture } from "./helpers.js";

// Nothing of the real SearXNG or Python is used: `tar` is the computer's own, everything else is a stand-in
// written in JavaScript, started the way the real program would be.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arviro-searxng-"));
const fixture = makeFixture();
const children = new Set();
after(() => {
  for (const child of children) { try { child.kill("SIGKILL"); } catch {} }
  fs.rmSync(root, { recursive: true, force: true });
  fixture.cleanup();
});

const node = (code, args, options) => {
  const child = spawn(process.execPath, ["-e", code, "--", ...args], options);
  children.add(child);
  child.on("close", () => children.delete(child));
  return child;
};
// The stand-in for `python -m searx.webapp`: /healthz, and /search in the JSON form when the settings allow it.
const WEBAPP = `
const http = require("node:http"); const fs = require("node:fs");
const settings = fs.readFileSync(process.env.SEARXNG_SETTINGS_PATH, "utf8");
http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") { res.writeHead(200); return res.end("OK"); }
  if (url.pathname === "/search" && url.searchParams.get("format") === "json" && settings.includes("- json")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ query: url.searchParams.get("q"), results: [{ url: "https://news.example/storm", title: "Storm tonight", content: "From the service in " + process.cwd().split(require("node:path").sep).at(-1) }] }));
  }
  res.writeHead(403); res.end();
}).listen(Number(process.env.SEARXNG_PORT), process.env.SEARXNG_BIND_ADDRESS);
`;

/**
 * A spawn that plays the programs an install and a start use. `pythons`: the version each Python name on the
 * computer answers with; `uv`: whether uv is there; `pipFails`: pip ends with an error.
 */
function tools({ pythons = { "python3.13": "3.13" }, uv = false, pipFails = false } = {}) {
  const calls = [];
  const commands = [];
  const spawnImpl = (command, args, options = {}) => {
    commands.push(command);
    calls.push([path.basename(command), ...args].join(" "));
    const name = path.basename(command);
    if (name === "tar") return spawn("tar", args, options);
    if (name === "uv") {
      if (!uv) return spawn(path.join(root, "no-such-program"), [], options);
      if (args[0] === "--version") return node("console.log('uv 0.9.0')", [], options);
      return node("const fs=require('node:fs'),path=require('node:path');const venv=process.argv.at(-1);fs.mkdirSync(path.join(venv,'bin'),{recursive:true});fs.writeFileSync(path.join(venv,'bin','python'),'');", args, options);
    }
    const inVenv = command.includes(`${path.sep}venv${path.sep}`);
    if (!inVenv && !Object.hasOwn(pythons, name)) return spawn(path.join(root, "no-such-program"), [], options);
    if (args[0] === "-c") return node(`console.log(${JSON.stringify(inVenv ? "3.13" : pythons[name])})`, [], options);
    if (args[0] === "-m" && args[1] === "venv") return node("const fs=require('node:fs'),path=require('node:path');const venv=process.argv.at(-1);fs.mkdirSync(path.join(venv,'bin'),{recursive:true});fs.writeFileSync(path.join(venv,'bin','python'),'');", args, options);
    if (args[0] === "-m" && args[1] === "pip") return node(pipFails ? "console.error('ERROR: No matching distribution found for lxml==6.2.1');process.exit(1)" : "console.log('Collecting flask==3.1.3');console.log('Successfully installed flask-3.1.3')", [], options);
    if (args[0] === "-m" && args[1] === "searx.webapp") return node(WEBAPP, [], options);
    return node("process.exit(2)", [], options);
  };
  return { spawnImpl, calls, commands };
}

/** An archive as GitHub serves one for a commit: one folder with the source in it. */
function archive({ whole = true } = {}) {
  const stage = fs.mkdtempSync(path.join(root, "stage-"));
  const top = path.join(stage, `searxng-${SEARXNG_COMMIT}`);
  fs.mkdirSync(path.join(top, "searx"), { recursive: true });
  if (whole) fs.writeFileSync(path.join(top, "searx", "webapp.py"), "# the web application\n");
  fs.writeFileSync(path.join(top, "requirements.txt"), "flask==3.1.3\n");
  const file = path.join(stage, "source.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", file, "-C", stage, `searxng-${SEARXNG_COMMIT}`]).status, 0);
  return fs.readFileSync(file);
}
function downloads(bytes, status = 200) {
  const asked = [];
  const fetchImpl = async (url) => { asked.push(String(url)); return new Response(status === 200 ? bytes : "Not Found", { status }); };
  return { fetchImpl, asked };
}
const freePort = () => new Promise((resolve) => { const probe = net.createServer().listen(0, "127.0.0.1", () => { const port = probe.address().port; probe.close(() => resolve(port)); }); });
const folder = (name) => path.join(root, name, "searxng");
// The stand-ins are known by their names alone; the real search for a program on the computer has its own test.
const locate = (name) => name;

test("findPython takes a Python that SearXNG runs on, and no other", async () => {
  assert.deepEqual(await findPython({ locate, spawnImpl: tools({ pythons: { "python3.12": "3.12", python3: "3.9" } }).spawnImpl }), { command: "python3.12", version: "3.12" });
  assert.deepEqual(await findPython({ locate, spawnImpl: tools({ pythons: { python3: "3.11" } }).spawnImpl }), { command: "python3", version: "3.11" });
  // Too new, too old, or not a Python at all.
  assert.equal(await findPython({ locate, spawnImpl: tools({ pythons: { python3: "3.15", python: "3.9", "python3.10": "2.7" } }).spawnImpl }), null);
  assert.equal(await findPython({ locate, spawnImpl: tools({ pythons: {} }).spawnImpl }), null);
});

test("programs are found where a server started by launchd or systemd does not look", async () => {
  // Such a server has a short PATH. Homebrew's folders and the user's own are looked in as well.
  const bin = path.join(root, "homebrew", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "uv"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "not-a-program"), "text");
  const path0 = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    const { findExecutable } = await import("../src/config.js");
    assert.equal(findExecutable("uv", [bin]) === path.join(bin, "uv") || findExecutable("uv", [bin]).endsWith("/uv"), true);
    assert.equal(findExecutable("not-a-program", [bin]), null, "a file that cannot be run is not a program");
    assert.equal(locateProgram("no-such-program-anywhere"), null);
    assert.equal(locateProgram("python", "win32"), "python", "on Windows the name is left to the system");
  } finally {
    process.env.PATH = path0;
  }
  // The install runs uv and Python by the place they were found at, not by their names.
  const found = { "python3.13": null, "python3.12": null, "python3.11": null, "python3.10": null, python3: "/usr/bin/python3", python: null, uv: "/opt/homebrew/bin/uv" };
  const { spawnImpl, commands, calls } = tools({ pythons: { python3: "3.9" }, uv: true });
  await installSearxng({ dir: folder("located"), fetchImpl: downloads(archive()).fetchImpl, spawnImpl, locate: (name) => found[name] });
  assert.deepEqual(commands.slice(0, 3), ["/usr/bin/python3", "/opt/homebrew/bin/uv", "tar"]);
  assert.ok(calls.includes(`uv venv --python 3.13 --seed ${searxngPaths(folder("located")).venv}`));
  assert.equal(commands[calls.indexOf(`uv venv --python 3.13 --seed ${searxngPaths(folder("located")).venv}`)], "/opt/homebrew/bin/uv");
});

test("the settings Arviro writes: SearXNG's defaults, JSON answers, a key of its own", () => {
  const text = searxngSettings();
  assert.match(text, /^use_default_settings: true$/m);
  assert.match(text, /^ {2}secret_key: "[0-9a-f]{64}"$/m);
  assert.match(text, /^ {2}limiter: false$/m);
  assert.match(text, /formats:\n {4}- html\n {4}- json\n/);
  assert.notEqual(searxngSettings(), text, "a new key each time");
  assert.doesNotMatch(text, /^\s*(?:port|bind_address):/m, "the address and the port come from Arviro at start");
});

test("install: the source, a Python environment, the packages, the settings, and a record of it", async () => {
  const dir = folder("install");
  const paths = searxngPaths(dir);
  const { spawnImpl, calls } = tools();
  const { fetchImpl, asked } = downloads(archive());
  const lines = [];
  assert.equal(searxngInstalled(dir), null);
  const result = await installSearxng({ locate, dir, fetchImpl, spawnImpl, log: (line) => lines.push(line) });
  assert.deepEqual(result, { commit: SEARXNG_COMMIT, python: "3.13", changed: true });
  assert.deepEqual(asked, [`https://github.com/searxng/searxng/archive/${SEARXNG_COMMIT}.tar.gz`]);
  assert.ok(fs.existsSync(path.join(paths.source, "searx", "webapp.py")), "the source without the archive's top folder");
  assert.ok(!fs.existsSync(path.join(dir, "source.tar.gz")), "the archive is gone");
  assert.ok(calls.includes(`python3.13 -m venv ${paths.venv}`));
  assert.ok(calls.includes(`python -m pip install --disable-pip-version-check --no-input -r ${path.join(paths.source, "requirements.txt")}`));
  assert.match(fs.readFileSync(paths.settings, "utf8"), /- json/);
  assert.equal(fs.statSync(paths.settings).mode & 0o077, 0, "the settings hold a key: for the owner only");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.installed, "utf8"))), ["commit", "python", "installedAt"]);
  assert.deepEqual(searxngInstalled(dir).commit, SEARXNG_COMMIT);
  assert.deepEqual(lines, [
    "downloading SearXNG",
    "making a Python environment with python3.13 (3.13)",
    "installing the Python packages of SearXNG (the first time this can take a few minutes)",
    "1 Python package installed",
    `installed SearXNG ${SEARXNG_COMMIT.slice(0, 7)} with Python 3.13 in ${dir}`,
  ]);

  // Installed already: nothing is fetched or run again.
  const again = downloads(archive());
  const second = tools();
  assert.equal((await installSearxng({ locate, dir, fetchImpl: again.fetchImpl, spawnImpl: second.spawnImpl })).changed, false);
  assert.deepEqual(again.asked, []);
  assert.deepEqual(second.calls, []);

  // Another commit (a later Arviro): the source and the packages are renewed, the owner's settings stay.
  fs.appendFileSync(paths.settings, "# a line of the owner\n");
  const later = await installSearxng({ locate, dir, fetchImpl: downloads(archive()).fetchImpl, spawnImpl: tools().spawnImpl, commit: "f".repeat(40), archiveUrl: "https://example.org/later.tar.gz" });
  assert.equal(later.changed, true);
  assert.equal(searxngInstalled(dir).commit, "f".repeat(40));
  assert.match(fs.readFileSync(paths.settings, "utf8"), /# a line of the owner/);
});

test("install without a fitting Python: uv fetches one, and without uv the owner is told what to do", async () => {
  const dir = folder("uv");
  const withUv = tools({ pythons: { python3: "3.15" }, uv: true });
  const lines = [];
  const result = await installSearxng({ locate, dir, fetchImpl: downloads(archive()).fetchImpl, spawnImpl: withUv.spawnImpl, log: (line) => lines.push(line) });
  assert.equal(result.changed, true);
  assert.ok(withUv.calls.includes(`uv venv --python 3.13 --seed ${searxngPaths(dir).venv}`));
  assert.ok(lines.includes("making a Python environment with uv (Python 3.13)"));
  assert.ok(!lines.some((line) => /uv 0\.9|Activate/.test(line)), "what uv prints is not the job's to show");

  const none = downloads(archive());
  await assert.rejects(installSearxng({ locate, dir: folder("no-python"), fetchImpl: none.fetchImpl, spawnImpl: tools({ pythons: { python3: "3.15" } }).spawnImpl, platform: "darwin" }),
    (error) => error instanceof ServiceError && /needs Python 3\.10 to 3\.13, and none was found on this computer, nor uv to fetch one \(brew install python@3\.13; or install uv\)/.test(error.message));
  assert.deepEqual(none.asked, [], "nothing is downloaded for an install that cannot be finished");
  assert.equal(searxngInstalled(folder("no-python")), null);
});

test("an install that fails leaves nothing that counts as installed", async () => {
  const failed = async (name, options, pattern) => {
    const dir = folder(name);
    const lines = [];
    await assert.rejects(installSearxng({ locate, dir, log: (line) => lines.push(line), ...options }), (error) => error instanceof ServiceError && pattern.test(error.message) && !error.message.includes(root), name);
    assert.equal(searxngInstalled(dir), null, name);
    return lines;
  };
  await failed("gone", { fetchImpl: downloads(null, 404).fetchImpl, spawnImpl: tools().spawnImpl }, /could not be downloaded: the server answered 404/);
  await failed("offline", { fetchImpl: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }, spawnImpl: tools().spawnImpl }, /could not be downloaded \(ENOTFOUND\)\. Is this computer online\?/);
  await failed("not-searxng", { fetchImpl: downloads(archive({ whole: false })).fetchImpl, spawnImpl: tools().spawnImpl }, /could not be unpacked/);
  assert.ok(!fs.existsSync(searxngPaths(folder("not-searxng")).source), "a broken download does not become the source");
  await failed("not-an-archive", { fetchImpl: downloads(Buffer.from("<html>an error page</html>")).fetchImpl, spawnImpl: tools().spawnImpl }, /could not be unpacked/);
  const lines = await failed("pip", { fetchImpl: downloads(archive()).fetchImpl, spawnImpl: tools({ pipFails: true }).spawnImpl }, /Python packages of SearXNG could not be installed/);
  assert.ok(lines.some((line) => /pip failed: ERROR: No matching distribution/.test(line)), "why, for the owner");
});

test("the service: started when asked, reused while it runs, stopped with the application", async () => {
  const dir = folder("service");
  await assert.rejects(createSearxng({ dir, port: await freePort(), spawnImpl: tools().spawnImpl }).ensure(), (error) => error instanceof ServiceError && /not installed yet/.test(error.message));
  await installSearxng({ locate, dir, fetchImpl: downloads(archive()).fetchImpl, spawnImpl: tools().spawnImpl });
  const port = await freePort();
  const { spawnImpl, calls } = tools();
  const lines = [];
  const service = createSearxng({ dir, port, spawnImpl, log: (line) => lines.push(line) });
  assert.equal(service.installed(), true);
  assert.equal(service.url, `http://127.0.0.1:${port}`);
  await Promise.all([service.ensure(), service.ensure()]);
  await service.ensure();
  assert.deepEqual(calls, ["python -m searx.webapp"], "one process for all who asked");
  assert.deepEqual(lines, [`starting the web search service (SearXNG) on http://127.0.0.1:${port}`]);
  assert.equal(await (await fetch(`${service.url}/healthz`)).text(), "OK");
  assert.ok(fs.existsSync(searxngPaths(dir).log), "what the service prints goes to a file of its own");

  // The web source asks through it.
  const web = createWeb({ web: { search: "searxng", url: null, managed: true, timeoutSeconds: 5 }, service });
  assert.deepEqual(await web.search("storm tonight"), [{ title: "Storm tonight", url: "https://news.example/storm", snippet: "From the service in src" }]);

  service.stop();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!(await fetch(`${service.url}/healthz`).then((response) => response.ok, () => false))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await assert.rejects(fetch(`${service.url}/healthz`));
});

test("the web through Arviro's own service: started by the first search, and in words when it is not installed", async () => {
  const port = await freePort();
  const config = fixtureConfig(fixture, { web: { search: "searxng", port } });
  assert.equal(config.web.managed, true);
  await installSearxng({ locate, dir: config.web.dir, fetchImpl: downloads(archive()).fetchImpl, spawnImpl: tools().spawnImpl });
  // The application makes its own service; here with the stand-in programs.
  const service = createSearxng({ dir: config.web.dir, port, spawnImpl: tools().spawnImpl });
  const arviro = createArviro(config, { web: createWeb({ web: config.web, service }) });
  try {
    const found = await arviro.search({ source: "web", query: "storm tonight" }, "all", { web: true });
    assert.equal(found.results[0].title, "Storm tonight");
  } finally {
    service.stop();
    arviro.close();
  }

  // Switched on, never installed: the reader is told the web cannot be searched; the log says why.
  const logged = [];
  const bare = fixtureConfig(makeBare(), { web: { search: "searxng", port: await freePort() } });
  const missing = createArviro(bare, { log: (line) => logged.push(line) });
  try {
    assert.ok(missing.searxng, "the application has a service of its own to start");
    assert.equal(missing.searxng.installed(), false);
    await assert.rejects(missing.search({ source: "web", query: "storm tonight" }, "all", { web: true }), (error) => error instanceof ServiceError && /^The web cannot be searched right now/.test(error.message));
    assert.match(logged.join("\n"), /web search failed: The web search service is not installed yet\./);
  } finally {
    missing.close();
  }
});

/** A fixture whose data folder has no search service in it. */
function makeBare() {
  const bare = makeFixture();
  after(() => bare.cleanup());
  return bare;
}

test("settings: Arviro's own service without web.url, the owner's with it", () => {
  const at = { configPath: path.join(root, "config", "config.json") };
  const own = normalizeConfig({ dataDir: path.join(root, "data"), web: { search: "searxng" } }, at).web;
  assert.deepEqual(own, { search: "searxng", url: null, managed: true, port: 8768, dir: path.join(root, "data", "searxng"), timeoutSeconds: 8 });
  const theirs = normalizeConfig({ dataDir: path.join(root, "data"), web: { search: "searxng", url: "http://127.0.0.1:8888/" } }, at).web;
  assert.deepEqual([theirs.managed, theirs.url], [false, "http://127.0.0.1:8888"]);
  assert.equal(normalizeConfig({ web: { search: "searxng", port: 9000 } }, at).web.port, 9000);
  assert.throws(() => normalizeConfig({ web: { search: "searxng", port: 70000 } }, at), /web\.port must be a port number/);
  assert.equal(normalizeConfig({}, at).web.managed, false, "off: nothing to run");
});

test("the environment check and the admin page's job for Arviro's own service", async () => {
  const bare = makeBare();
  const status = { index: { exists: false }, sources: [] };
  // The admin page reloads the configuration from its file after the install, so this server starts from a file.
  const configPath = path.join(bare.root, "searxng-config.json");
  fs.writeFileSync(configPath, JSON.stringify({ dataDir: path.join(bare.root, "searxng-data"), sources: { library: { path: bare.library, description: "Test library" } }, kiwix: { zimDir: path.join(bare.root, "no-zim") }, embedding: { provider: "none" }, server: { port: 0 }, web: { search: "searxng", port: await freePort() }, library: { keepAwake: false } }));
  const config = loadConfig(configPath);
  const line = async () => (await checkEnvironment(config, status, { platform: "linux" })).find((check) => check.id === "web");
  const before = await line();
  assert.deepEqual([before.ok, before.detail, before.fix], [false, "not installed yet", "searxng"]);
  assert.match(before.advice.text, /Let Arviro install its web search service \(SearXNG, about 160 MB; it needs Python 3\.10 to 3\.13, or uv\)/);

  const application = createArviro(config);
  const { fetchImpl, asked } = downloads(archive());
  const server = await startHttpServer(application, { guard: createGuard(), version: "9.9.9", admin: { configPath, searxng: { spawnImpl: tools().spawnImpl, fetchImpl, locate } } });
  try {
    const post = (body) => fetch(`${server.url}/admin/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ job: "searxng" })).status, 202);
    let job;
    do { job = (await (await fetch(`${server.url}/admin/api/jobs`)).json()).job; await new Promise((resolve) => setTimeout(resolve, 50)); } while (job.status === "running");
    assert.equal(job.status, "done", job.error);
    assert.equal(job.name, "install the web search service");
    assert.equal(asked.length, 1);
    const afterwards = await line();
    assert.equal(afterwards.ok, true);
    assert.match(afterwards.detail, new RegExp(`^Arviro's own, SearXNG ${SEARXNG_COMMIT.slice(0, 7)} with Python 3\\.13; the server starts it on port \\d+ of this computer$`));
    assert.ok(job.lines.some((entry) => /the web search service is starting/.test(entry)), JSON.stringify(job.lines));
    // The running server starts the service right after the install, without waiting for a search.
    let up = false;
    for (let attempt = 0; attempt < 60 && !up; attempt += 1) {
      up = await fetch(`http://127.0.0.1:${config.web.port}/healthz`).then((response) => response.ok, () => false);
      if (!up) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(up, true);
  } finally {
    await server.close();
    server.current().close();
  }

  // With a service of the owner's own, or with the web off, there is nothing for Arviro to install.
  for (const web of [{ search: "searxng", url: "http://127.0.0.1:8888" }, {}]) {
    const other = createArviro(fixtureConfig(bare, { web, server: { port: 0 } }));
    const second = await startHttpServer(other, { guard: createGuard(), version: "9.9.9", admin: { configPath: path.join(bare.root, "config.json") } });
    try {
      const refused = await fetch(`${second.url}/admin/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job: "searxng" }) });
      assert.equal(refused.status, 400);
      assert.equal(other.searxng, null);
    } finally {
      await second.close();
      second.current().close();
    }
  }
});
