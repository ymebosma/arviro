// The web search service as a part of Arviro: with web.search on and no web.url of the owner's own, Arviro
// installs SearXNG (https://docs.searxng.org) in a folder under dataDir and runs it as a child process on a
// loopback port, as it does kiwix-serve for ZIM books. An owner who leaves the web off gets none of it.
//
// SearXNG is a program of its own, in Python; it is not part of this repository and is fetched when the owner
// asks for it: its source as an archive of one fixed commit, its Python packages with pip into a virtual
// environment beside it. It needs Python 3.10 to 3.13 on the computer, or `uv` to fetch one.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { findExecutable } from "./config.js";
import { ServiceError } from "./text.js";

// The commit of SearXNG that Arviro installs: the one that was tried with Arviro. A later one comes with a later Arviro.
export const SEARXNG_COMMIT = "24d2ed53d4df3d2693700beae5c2db3a610e67e3";
export const SEARXNG_ARCHIVE_URL = `https://github.com/searxng/searxng/archive/${SEARXNG_COMMIT}.tar.gz`;
const USER_AGENT = "arviro-setup (https://github.com/ymebosma/arviro)";
const MAX_ARCHIVE_BYTES = 300 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const STEP_TIMEOUT_MS = 20 * 60 * 1000;
// SearXNG says Python 3.10 or newer and lists up to 3.13; its fixed packages have no builds for newer ones yet.
const PYTHON_MIN = 10;
const PYTHON_MAX = 13;
const PYTHON_NAMES = ["python3.13", "python3.12", "python3.11", "python3.10", "python3", "python"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Where a program is: on the PATH, or in the folders where Homebrew, the user and uv's installer put programs.
 * A server started by launchd or systemd has a short PATH without those folders, so the name alone is not enough.
 * On Windows the name is left to the system.
 */
export function locateProgram(name, platform = process.platform) {
  if (platform === "win32") return name;
  return findExecutable(name) || findExecutable(name, [path.join(os.homedir(), ".cargo", "bin")]);
}

/** Where the parts of the service are, inside its folder. */
export function searxngPaths(dir, platform = process.platform) {
  const venv = path.join(dir, "venv");
  return {
    dir,
    source: path.join(dir, "src"),
    venv,
    python: platform === "win32" ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python"),
    settings: path.join(dir, "settings.yml"),
    installed: path.join(dir, "installed.json"),
    log: path.join(dir, "searxng.log"),
  };
}

/** What is installed: { commit, python, installedAt }, or null. */
export function searxngInstalled(dir, platform = process.platform) {
  const paths = searxngPaths(dir, platform);
  try {
    const record = JSON.parse(fs.readFileSync(paths.installed, "utf8"));
    if (!fs.existsSync(path.join(paths.source, "searx", "webapp.py")) || !fs.existsSync(paths.python)) return null;
    return { commit: String(record.commit || ""), python: String(record.python || ""), installedAt: String(record.installedAt || "") };
  } catch {
    return null;
  }
}

/** Run a program to its end. Resolves { code, output } (the last part of what it printed); never throws for a non-zero exit. */
function run(spawnImpl, command, args, { cwd, timeoutMs = STEP_TIMEOUT_MS, line = () => {} } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let child;
    try { child = spawnImpl(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); }
    catch (error) { return resolve({ code: -1, output: error.message, missing: error.code === "ENOENT" }); }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    const take = (chunk) => {
      const text = chunk.toString("utf8");
      output = (output + text).slice(-4000);
      for (const part of text.split("\n")) if (part.trim()) line(part.trim().slice(0, 300));
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, output: error.message, missing: error.code === "ENOENT" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, output }); });
  });
}

/** A Python on this computer that SearXNG runs on: { command, version }, or null. */
export async function findPython({ spawnImpl = spawn, names = PYTHON_NAMES, locate = locateProgram } = {}) {
  for (const name of names) {
    const command = locate(name);
    if (!command) continue;
    const { code, output } = await run(spawnImpl, command, ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { timeoutMs: 15_000 });
    const match = code === 0 ? output.trim().match(/^3\.(\d{1,2})$/) : null;
    if (match && Number(match[1]) >= PYTHON_MIN && Number(match[1]) <= PYTHON_MAX) return { command, version: `3.${match[1]}` };
  }
  return null;
}

/** The settings of the service: SearXNG's own defaults, with the JSON answers Arviro reads and a key of its own. */
export function searxngSettings(secret = crypto.randomBytes(32).toString("hex")) {
  return [
    "# Written by Arviro for its own web search service. The address and the port come from Arviro when it starts the service.",
    "use_default_settings: true",
    "server:",
    `  secret_key: "${secret}"`,
    "  limiter: false",
    "search:",
    "  formats:",
    "    - html",
    "    - json",
    "",
  ].join("\n");
}

/**
 * Install SearXNG in `dir`, or bring an installed one to SEARXNG_COMMIT. Steps are told through `log`.
 * @returns {Promise<{ commit: string, python: string, changed: boolean }>}
 */
export async function installSearxng({ dir, log = () => {}, fetchImpl = fetch, spawnImpl = spawn, platform = process.platform, archiveUrl = SEARXNG_ARCHIVE_URL, commit = SEARXNG_COMMIT, locate = (name) => locateProgram(name, platform) } = {}) {
  const paths = searxngPaths(dir, platform);
  const have = searxngInstalled(dir, platform);
  if (have && have.commit === commit) {
    log(`the web search service is installed (SearXNG ${commit.slice(0, 7)}, Python ${have.python})`);
    return { commit, python: have.python, changed: false };
  }
  fs.mkdirSync(dir, { recursive: true });

  // A Python to make the virtual environment with; without one, uv can fetch one.
  const python = await findPython({ spawnImpl, locate });
  const uvPath = python ? null : locate("uv");
  const uv = uvPath && (await run(spawnImpl, uvPath, ["--version"], { timeoutMs: 15_000 })).code === 0 ? uvPath : null;
  if (!python && !uv) {
    const advice = platform === "darwin" ? "brew install python@3.13" : platform === "win32" ? "winget install Python.Python.3.13" : "install python3 and python3-venv with your package manager";
    throw new ServiceError(`The web search service needs Python 3.10 to 3.13, and none was found on this computer, nor uv to fetch one (${advice}; or install uv).`);
  }

  log("downloading SearXNG");
  const archive = path.join(dir, "source.tar.gz");
  let response;
  try { response = await fetchImpl(archiveUrl, { headers: { "user-agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }); }
  catch (error) { throw new ServiceError(`SearXNG could not be downloaded (${error.cause?.code || error.name || "error"}). Is this computer online?`); }
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); throw new ServiceError(`SearXNG could not be downloaded: the server answered ${response.status}.`); }
  let size = 0;
  const counted = async function* (stream) {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) throw new ServiceError("The download of SearXNG is unexpectedly large; it was stopped.");
      yield chunk;
    }
  };
  try { await pipeline(Readable.fromWeb(response.body), counted, fs.createWriteStream(archive)); }
  catch (error) {
    fs.rmSync(archive, { force: true });
    if (error instanceof ServiceError) throw error;
    throw new ServiceError("The download of SearXNG broke off. Try again.");
  }

  // Unpacked beside the old source and swapped in when it is whole.
  const fresh = `${paths.source}.new`;
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.mkdirSync(fresh, { recursive: true });
  const unpacked = await run(spawnImpl, "tar", ["-xzf", archive, "-C", fresh, "--strip-components=1"]);
  fs.rmSync(archive, { force: true });
  if (unpacked.code !== 0 || !fs.existsSync(path.join(fresh, "searx", "webapp.py")) || !fs.existsSync(path.join(fresh, "requirements.txt"))) {
    fs.rmSync(fresh, { recursive: true, force: true });
    log(`unpacking failed: ${unpacked.output.trim().split("\n").at(-1) || "the archive does not hold SearXNG"}`);
    throw new ServiceError("The download of SearXNG could not be unpacked.");
  }
  fs.rmSync(paths.source, { recursive: true, force: true });
  fs.renameSync(fresh, paths.source);

  if (!fs.existsSync(paths.python)) {
    log(python ? `making a Python environment with ${python.command} (${python.version})` : "making a Python environment with uv (Python 3.13)");
    // What uv prints is for someone at a terminal ("Activate with: …"); it stays out of the job's lines.
    const made = python
      ? await run(spawnImpl, python.command, ["-m", "venv", paths.venv])
      : await run(spawnImpl, uv, ["venv", "--python", "3.13", "--seed", paths.venv]);
    if (made.code !== 0 || !fs.existsSync(paths.python)) {
      fs.rmSync(paths.venv, { recursive: true, force: true });
      log(`the Python environment could not be made: ${made.output.trim().split("\n").at(-1) || "unknown reason"}`);
      throw new ServiceError("The Python environment for the web search service could not be made. On Debian and Ubuntu, python3-venv has to be installed.");
    }
  }
  log("installing the Python packages of SearXNG (the first time this can take a few minutes)");
  const packages = await run(spawnImpl, paths.python, ["-m", "pip", "install", "--disable-pip-version-check", "--no-input", "-r", path.join(paths.source, "requirements.txt")], { line: (text) => {
    // pip names every package; the owner gets the end of it, and an error as pip words it.
    if (text.startsWith("Successfully installed ")) { const count = text.split(" ").length - 2; log(`${count} Python ${count === 1 ? "package" : "packages"} installed`); }
    else if (text.startsWith("ERROR")) log(text);
  } });
  if (packages.code !== 0) {
    log(`pip failed: ${packages.output.trim().split("\n").at(-1) || "unknown reason"}`);
    throw new ServiceError("The Python packages of SearXNG could not be installed. Is this computer online?");
  }
  const version = (await run(spawnImpl, paths.python, ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { timeoutMs: 15_000 })).output.trim() || python?.version || "3.13";
  if (!fs.existsSync(paths.settings)) fs.writeFileSync(paths.settings, searxngSettings(), { mode: 0o600 });
  fs.writeFileSync(paths.installed, `${JSON.stringify({ commit, python: version, installedAt: new Date().toISOString() }, null, 2)}\n`);
  log(`installed SearXNG ${commit.slice(0, 7)} with Python ${version} in ${dir}`);
  return { commit, python: version, changed: true };
}

/**
 * The service as a child process.
 * @param {object} options
 * @param {string} options.dir   the folder of the service (under dataDir)
 * @param {number} options.port  the loopback port it listens on
 */
export function createSearxng({ dir, port, log = () => {}, fetchImpl = fetch, spawnImpl = spawn, platform = process.platform, startSeconds = 45 }) {
  const paths = searxngPaths(dir, platform);
  const url = `http://127.0.0.1:${port}`;
  let child = null;
  let starting = null;

  async function healthy() {
    try { return (await fetchImpl(`${url}/healthz`, { signal: AbortSignal.timeout(2000) })).status === 200; } catch { return false; }
  }

  async function start() {
    if (!searxngInstalled(dir, platform)) throw new ServiceError("The web search service is not installed yet.");
    let spawnError = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      log(`starting the web search service (SearXNG) on ${url}`);
      // What SearXNG prints goes to a file of its own, started anew each time.
      const out = fs.openSync(paths.log, "w");
      const started = spawnImpl(paths.python, ["-m", "searx.webapp"], {
        cwd: paths.source,
        env: { ...process.env, SEARXNG_SETTINGS_PATH: paths.settings, SEARXNG_BIND_ADDRESS: "127.0.0.1", SEARXNG_PORT: String(port) },
        stdio: ["ignore", out, out],
        windowsHide: true,
      });
      fs.closeSync(out);
      started.on("error", (error) => {
        spawnError = error;
        if (child === started) child = null;
      });
      child = started;
    }
    for (let attempt = 0; attempt < startSeconds * 4; attempt += 1) {
      if (await healthy()) return;
      if (spawnError) {
        log(`the web search service could not be started: ${spawnError.message}`);
        throw new ServiceError("The web search service could not be started.");
      }
      if (!child || child.exitCode !== null || child.signalCode !== null) break;
      await sleep(250);
    }
    log(`the web search service did not become ready on port ${port}; its own log is ${paths.log}`);
    throw new ServiceError("The web search service did not start.");
  }

  /** Make sure the service answers; start it when needed. A running one is reused. */
  async function ensure() {
    if (await healthy()) return;
    if (!starting) starting = start().finally(() => { starting = null; });
    await starting;
  }

  function stop() {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    child = null;
  }

  return { url, ensure, stop, installed: () => Boolean(searxngInstalled(dir, platform)) };
}
