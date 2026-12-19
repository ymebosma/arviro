// Loads and validates the configuration file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PASSAGE_CHARS } from "./text.js";

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".config", "arviro", "config.json");
const SOURCE_ID = /^[a-z][a-z0-9_-]{0,30}$/;
const DEFAULT_EXCLUDES = [".git", "node_modules", "zim", "pmtiles", "vendor"];
/** Where `arviro setup` puts helper programs it downloads itself (kiwix-serve): a folder of the user, no administrator needed. */
export function userBinDir(platform = process.platform) {
  if (platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Arviro", "bin");
  return path.join(os.homedir(), ".local", "bin");
}

const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", userBinDir(), "/usr/bin", "/bin"];

// Dutch question words mapped to the English terms used in most reference documents.
const DEFAULT_QUERY_EXPANSIONS = [
  ["\\b(?:thuis|huis|huishouden)\\b", "home household"],
  ["\\b(?:medisch|medische|eerste\\s*hulp|eerstehulp)\\b", "medical first aid"],
  ["\\b(?:noodsituatie|noodsituaties|noodgeval|noodgevallen)\\b", "emergency"],
  ["\\b(?:middelen|uitrusting|benodigdheden|voorraad|voorraden)\\b", "supplies equipment kit contents"],
  ["\\b(?:verband|verbanden|wond|wonden|bloeding|bloedingen)\\b", "bandages dressings wound bleeding"],
  ["\\b(?:handschoen|handschoenen|oogbescherming|ontsmetting)\\b", "gloves eye protection antiseptic"],
  ["\\b(?:reanimatie|hartstilstand)\\b", "CPR resuscitation cardiac arrest"],
  ["\\b(?:brandwond|brandwonden)\\b", "burn burns"],
  ["\\b(?:drinkwater|water\\s+zuiveren)\\b", "drinking water water treatment"],
  ["\\b(?:stroomuitval|stroomstoring)\\b", "power outage"],
  ["\\b(?:onderdak|schuilplaats)\\b", "shelter"],
];

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export function expandHome(value) {
  const text = String(value);
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return text;
}

function resolvePath(value, baseDir) {
  return path.resolve(baseDir, expandHome(value));
}

/** Find an executable by name on PATH and in the usual Homebrew and user directories. */
export function findExecutable(name, extraDirs = EXTRA_BIN_DIRS) {
  const directories = [...String(process.env.PATH || "").split(path.delimiter), ...extraDirs].filter(Boolean);
  for (const directory of new Set(directories)) {
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function toolPath(configured, name, baseDir) {
  if (configured === false) return null;
  if (configured) return resolvePath(configured, baseDir);
  return findExecutable(name);
}

/**
 * A thinking setting: unset (null), on or off, or the name of a level that Ollama passes to a model that has
 * levels. "true" and "false" as text mean on and off.
 */
function thinkSetting(value, name) {
  if (value == null) return null;
  if (typeof value !== "string") return Boolean(value);
  const level = value.trim().toLowerCase();
  if (level === "true" || level === "false") return level === "true";
  if (!/^[a-z]{2,20}$/.test(level)) throw new ConfigError(`${name} is true, false, or the name of a thinking level such as "low" or "high".`);
  return level;
}

function asObject(value, label) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ConfigError(`${label} must be an object.`);
  return value;
}

/**
 * web: the web as a source for a conversation whose reader asks for it. Off unless `web.search` is "searxng".
 * Without `web.url` the search service is Arviro's own: SearXNG, installed under dataDir and run on the loopback
 * port `web.port` (`managed`). With `web.url` it is a SearXNG service the owner runs himself.
 */
function webSetting(value, sources, dataDir) {
  const input = asObject(value, "web");
  const search = input.search == null || input.search === false || input.search === "off" ? false : String(input.search).trim().toLowerCase();
  const web = { search, url: null, managed: false, port: Number(input.port ?? 8768), dir: path.join(dataDir, "searxng"), timeoutSeconds: Number(input.timeoutSeconds ?? 8) };
  if (!Number.isFinite(web.timeoutSeconds) || web.timeoutSeconds < 1 || web.timeoutSeconds > 60) throw new ConfigError("web.timeoutSeconds must be a number of seconds from 1 to 60.");
  if (!Number.isInteger(web.port) || web.port < 1 || web.port > 65535) throw new ConfigError("web.port must be a port number.");
  if (!search) return web;
  if (search !== "searxng") throw new ConfigError('web.search must be false or "searxng" (the SearXNG search service: Arviro\'s own, or yours at web.url).');
  if (input.url == null || input.url === "") web.managed = true;
  else {
    let url;
    try { url = new URL(String(input.url)); } catch { url = null; }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) throw new ConfigError('web.url must be the address of your own SearXNG search service, for example "http://127.0.0.1:8888"; leave it out to let Arviro run the service.');
    web.url = url.href.replace(/\/+$/, "");
  }
  // The model names the web by this id, next to the ids of the sources.
  if (Object.hasOwn(sources, "web")) throw new ConfigError('With web.search on, "web" is the name of the web as a source; give the source "web" under "sources" another id.');
  return web;
}

/** search.passageChars: the size of a passage, a whole number of characters within sensible bounds. */
function passageCharsSetting(value) {
  if (value == null) return DEFAULT_PASSAGE_CHARS;
  if (!Number.isInteger(value) || value < 300 || value > 4000) throw new ConfigError("search.passageChars must be a whole number from 300 to 4000.");
  return value;
}

// A name and a line for the readers of the chat page: short, so that a list of sources stays a list.
const SOURCE_NAME_CHARS = 60;
const SOURCE_LINE_CHARS = 120;
const SOURCE_GROUP_CHARS = 40;

/**
 * chat.sourceNames: per source id a `name`, a line `about` it and the `group` (a subject) it is listed under, for
 * the people who read the chat page. The description of a source is written for the model; these are not sent to
 * it. An id that names no source (a book that is not downloaded yet) is kept and waits. The groups stand on the
 * page in the order in which they first occur here.
 */
function sourceNamesSetting(value) {
  const names = {};
  for (const [id, entry] of Object.entries(asObject(value, "chat.sourceNames"))) {
    const given = asObject(entry, `chat.sourceNames.${id}`);
    const text = (key, most) => {
      if (given[key] == null) return "";
      if (typeof given[key] !== "string") throw new ConfigError(`chat.sourceNames.${id}.${key} must be text.`);
      return given[key].split(/\s+/).filter(Boolean).join(" ").slice(0, most);
    };
    const name = text("name", SOURCE_NAME_CHARS);
    const about = text("about", SOURCE_LINE_CHARS);
    // The subject the page lists it under, with the other sources of that subject.
    const group = text("group", SOURCE_GROUP_CHARS);
    if (name || about || group) names[id] = { ...(name ? { name } : {}), ...(about ? { about } : {}), ...(group ? { group } : {}) };
  }
  return names;
}

/** chat.remember: per scope the id of the document source that keeps its conversations. */
function rememberSetting(value, sources) {
  const input = asObject(value, "chat.remember");
  const remember = {};
  for (const [scope, id] of Object.entries(input)) {
    if (scope !== "all" && scope !== "public") throw new ConfigError(`chat.remember.${scope}: the scopes are "all" and "public".`);
    if (id == null || id === false || id === "") continue;
    const source = sources[String(id)];
    if (!source || source.type !== "documents") throw new ConfigError(`chat.remember.${scope}: "${id}" is not a document source under "sources".`);
    remember[scope] = source.id;
  }
  return remember;
}

function documentSource(id, raw, baseDir) {
  const entry = asObject(raw, `sources.${id}`);
  if (!entry.path) throw new ConfigError(`sources.${id}.path is required.`);
  const routes = (entry.routes || []).map((route, index) => {
    if (!route?.prefix || !Array.isArray(route.terms)) throw new ConfigError(`sources.${id}.routes[${index}] needs "prefix" and "terms".`);
    return { prefix: String(route.prefix).replace(/^\/+|\/+$/g, ""), terms: route.terms.map((term) => String(term).toLocaleLowerCase("nl")) };
  });
  return {
    id,
    type: "documents",
    root: resolvePath(entry.path, baseDir),
    description: String(entry.description || `Documents in ${entry.path}`),
    private: entry.private === true,
    expandQueries: entry.expandQueries === true,
    routes,
    exclude: new Set([...DEFAULT_EXCLUDES, ...(entry.exclude || []).map(String)]),
    nested: [], // folders of other sources that lie inside this one; filled in below
  };
}

function realPathOrSelf(target) {
  try { return fs.realpathSync(target); } catch { return target; }
}

/**
 * A source folder inside another source's folder is left out of the outer source.
 * Its documents are then found in one place only, and a private folder inside a public one stays private.
 */
function linkNestedSources(documentSources) {
  for (const outer of documentSources) {
    for (const inner of documentSources) {
      if (outer === inner) continue;
      const relative = path.relative(realPathOrSelf(outer.root), realPathOrSelf(inner.root));
      if (relative === "") throw new ConfigError(`Sources "${outer.id}" and "${inner.id}" use the same folder.`);
      const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
      if (!outside) outer.nested.push(inner.root);
    }
  }
}

/**
 * The series of a ZIM name: "wikipedia_nl_all_nopic_2026-04" belongs to "wikipedia_nl_all_nopic".
 * A second edition in one month has a letter behind its date ("nhs.uk_en_medicines_2026-09b").
 */
export function zimSeries(name) {
  return String(name).replace(/\.zim$/, "").replace(/_\d{4}-\d{2}(?:-\d{2})?[a-z]?$/, "");
}

/**
 * A source id from a part of a ZIM name. Books of a website are named after its address ("nhs.uk",
 * "diy.stackexchange.com"); a source id has no dots, so those become "nhs-uk" and "diy-stackexchange-com".
 */
function zimSourceId(text) {
  let id = "";
  for (const character of String(text).toLowerCase()) {
    const plain = (character >= "a" && character <= "z") || (character >= "0" && character <= "9") || character === "_" || character === "-";
    if (plain) id += character;
    else if (id && !id.endsWith("-")) id += "-";
  }
  while (id.endsWith("-")) id = id.slice(0, -1);
  return id.slice(0, 31);
}

/** The language of a ZIM series by its name ("nl" in "wikipedia_nl_all_nopic"), or null when the name does not say. */
export function zimLanguage(series) {
  const part = String(series).split("_")[1] || "";
  return /^[a-z]{2,3}$/.test(part) && part !== "all" ? part : null;
}

/**
 * The source ids for a set of ZIM series. A series is normally named after its first part ("wikipedia" for
 * "wikipedia_nl_all_nopic"). When several series share that part, each gets its series without the flavour
 * ("wikipedia_nl_all" and "wikipedia_en_medicine"), and the full series when even that is shared.
 * Returns a Map from series to { sourceId, reason }, where reason names the series it had to make way for.
 */
export function zimSourceIds(seriesList) {
  const bySeries = new Map();
  const groups = new Map();
  for (const series of seriesList) {
    const first = zimSourceId(series.split("_")[0]);
    if (!groups.has(first)) groups.set(first, []);
    groups.get(first).push(series);
  }
  for (const [first, group] of groups) {
    if (group.length === 1) { bySeries.set(group[0], { sourceId: first, reason: null }); continue; }
    const shorter = (series) => zimSourceId(series.replace(/_[^_]+$/, ""));
    const counts = new Map();
    for (const series of group) counts.set(shorter(series), (counts.get(shorter(series)) || 0) + 1);
    for (const series of group) {
      const candidate = counts.get(shorter(series)) === 1 ? shorter(series) : zimSourceId(series);
      const others = group.filter((other) => other !== series);
      bySeries.set(series, { sourceId: candidate, reason: `${others.join(" and ")} also start${others.length === 1 ? "s" : ""} with "${first}"` });
    }
  }
  return bySeries;
}

/**
 * ZIM files in a directory, newest edition per series.
 * "wikipedia_nl_all_nopic_2026-04.zim" belongs to series "wikipedia_nl_all_nopic" and source "wikipedia",
 * unless another series starts with "wikipedia" too; see zimSourceIds.
 */
export function discoverBooks(zimDir) {
  let names;
  try { names = fs.readdirSync(zimDir).filter((name) => name.endsWith(".zim")).sort(); } catch { return []; }
  const newest = new Map();
  for (const fileName of names) {
    const name = fileName.slice(0, -4);
    const series = zimSeries(name);
    newest.set(series, { name, series, file: path.join(zimDir, fileName) });
  }
  const ids = zimSourceIds([...newest.keys()]);
  return [...newest.values()].map((book) => ({ ...book, sourceId: ids.get(book.series).sourceId, idReason: ids.get(book.series).reason, language: zimLanguage(book.series) }));
}

const ZIM_NAME = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const CHECKSUM_LITERAL = /^(?:(md5|sha1|sha256):)?([0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ALGORITHM_BY_LENGTH = { 32: "md5", 40: "sha1", 64: "sha256" };
const MAX_RANGE = 500;

function httpUrl(value, label) {
  let url;
  try { url = new URL(String(value)); } catch { throw new ConfigError(`${label} is not a valid URL.`); }
  if (!["http:", "https:"].includes(url.protocol)) throw new ConfigError(`${label} must be an http or https URL.`);
  return url;
}

/**
 * A file inside a document source, as a download entry names it: a relative path with plain segments.
 * Returns the path with "/" separators, or throws.
 */
export function relativeFilePath(value, label) {
  const text = String(value ?? "").trim().replace(/\\/g, "/");
  if (!text) throw new ConfigError(`${label} needs a file path inside the source folder.`);
  if (text.startsWith("/") || /^[a-z]:/i.test(text) || text.startsWith("~")) throw new ConfigError(`${label}: give the path relative to the source folder, not "${text}".`);
  const segments = text.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) throw new ConfigError(`${label}: "${text}" must not contain empty, hidden or ".." path segments.`);
  return segments.join("/");
}

/** The numbers of a `range` ([from, to]) as zero-padded strings, `pad` wide (the width of `to` by default). */
function rangeNumbers(entry, label) {
  const range = entry.range;
  if (!Array.isArray(range) || range.length !== 2 || !range.every((value) => Number.isInteger(value) && value >= 0)) throw new ConfigError(`${label}.range must be [first, last], two whole numbers.`);
  const [from, to] = range;
  if (to < from) throw new ConfigError(`${label}.range: the last number is smaller than the first.`);
  if (to - from + 1 > MAX_RANGE) throw new ConfigError(`${label}.range covers more than ${MAX_RANGE} files.`);
  const width = entry.pad == null ? String(to).length : Number(entry.pad);
  if (!Number.isInteger(width) || width < 1 || width > 10) throw new ConfigError(`${label}.pad must be a whole number from 1 to 10.`);
  const numbers = [];
  for (let value = from; value <= to; value += 1) numbers.push(String(value).padStart(width, "0"));
  return numbers;
}

/**
 * The files of a "file" download entry: [{ relative, url }]. One file, or with `range` a numbered series in
 * which "{n}" in the path and the URL stands for the number. Throws a ConfigError on a bad entry.
 */
export function expandFileEntry(entry, label = "The file entry") {
  const relative = relativeFilePath(entry.file, label);
  if (!entry.url) throw new ConfigError(`${label}: a file entry needs the "url" to download it from.`);
  const rawUrl = String(entry.url);
  if (entry.range == null) {
    if (relative.includes("{n}") || rawUrl.includes("{n}")) throw new ConfigError(`${label}: "{n}" needs a "range" ([first, last]).`);
    return [{ relative, url: httpUrl(rawUrl, `${label}.url`).href, number: null }];
  }
  if (!relative.includes("{n}") || !rawUrl.includes("{n}")) throw new ConfigError(`${label}: with "range", both the file path and the URL need "{n}" where the number goes.`);
  return rangeNumbers(entry, label).map((number) => ({ relative: relative.replaceAll("{n}", number), url: httpUrl(rawUrl.replaceAll("{n}", number), `${label}.url`).href, number }));
}

function freeSpaceSetting(value) {
  const amount = Number(value ?? 5);
  if (!Number.isFinite(amount) || amount < 0) throw new ConfigError("library.minFreeGb must be a number of gigabytes, or 0 for no check.");
  return amount;
}

/** `file` (as an entry writes it, "{n}" and all) without the folder `folder` in front, or null when it does not begin with it. */
function insideFolder(file, folder) {
  const prefix = `${folder.split(path.sep).join("/")}/`;
  const written = file.replace(/^\.?\//, "");
  return written.startsWith(prefix) ? written.slice(prefix.length) : null;
}

/** The document sources whose folder holds `file`, outermost first. */
function enclosingSources(file, documentSources) {
  const real = path.join(realPathOrSelf(path.dirname(file)), path.basename(file));
  return documentSources.filter((candidate) => {
    const relative = path.relative(realPathOrSelf(candidate.root), real);
    return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }).sort((a, b) => realPathOrSelf(a.root).length - realPathOrSelf(b.root).length);
}

/** The document source whose folder holds `file` most closely, or null: the innermost of nested sources. */
function innermostSource(file, documentSources) {
  return enclosingSources(file, documentSources).at(-1) || null;
}

/**
 * The download list of the library manager (`arviro library`).
 * A ZIM entry names a book in the Kiwix catalogue; a map entry names a region of `maps.regions` and the URL of its extract;
 * a file entry names a file inside a document source and the URL to fetch it from (a `range` makes it a numbered series).
 */
function libraryConfig(input, { zimDir, regions, dataDir, sources }) {
  const list = input.downloads ?? [];
  if (!Array.isArray(list)) throw new ConfigError("library.downloads must be a list.");
  const downloads = [];
  const ids = new Set();
  list.forEach((raw, index) => {
    const label = `library.downloads[${index}]`;
    const entry = asObject(raw, label);
    let item;
    if ([entry.zim, entry.map, entry.file].filter((value) => value != null).length > 1) throw new ConfigError(`${label} must have one of "zim", "map" or "file", not several.`);
    const items = [];
    if (entry.zim != null) {
      const name = String(entry.zim);
      if (!ZIM_NAME.test(name)) throw new ConfigError(`${label}: "${name}" is not a ZIM name.`);
      if (zimSeries(name) !== name) throw new ConfigError(`${label}: give the ZIM name without the edition date ("${zimSeries(name)}").`);
      if (!zimDir) throw new ConfigError(`${label}: set kiwix.zimDir, the folder where ZIM files are kept.`);
      item = { id: name, kind: "zim", name, checksum: entry.checksum !== false };
    } else if (entry.map != null) {
      const region = String(entry.map);
      if (!regions[region]) throw new ConfigError(`${label}: "${region}" is not a region under maps.regions.`);
      if (!entry.url) throw new ConfigError(`${label}: a map entry needs the "url" of the extract.`);
      const url = httpUrl(entry.url, `${label}.url`);
      let checksum = `${url.href}.md5`;
      if (entry.checksum === false) checksum = null;
      else if (entry.checksum != null) checksum = httpUrl(new URL(String(entry.checksum), url).href, `${label}.checksum`).href;
      item = { id: region, kind: "map", region, file: regions[region], url: url.href, checksum };
    } else if (entry.file != null) {
      const documentSources = Object.values(sources).filter((source) => source.type === "documents");
      const sourceId = entry.source != null ? String(entry.source) : documentSources.length === 1 ? documentSources[0].id : null;
      if (!sourceId) throw new ConfigError(`${label}: say in "source" which document source the file belongs to (${documentSources.map((source) => source.id).join(", ") || "none configured"}).`);
      const source = sources[sourceId];
      if (!source || source.type !== "documents") throw new ConfigError(`${label}: "${sourceId}" is not a document source.`);
      // The checksum is a literal hash to pin a version to, a URL of a checksum file ("{n}" allowed with a range), or nothing.
      const literal = entry.checksum != null && entry.checksum !== false ? String(entry.checksum).match(CHECKSUM_LITERAL) : null;
      const checksumHex = literal ? { algorithm: (literal[1] || ALGORITHM_BY_LENGTH[literal[2].length]).toLowerCase(), hex: literal[2].toLowerCase() } : null;
      const note = entry.note == null ? null : String(entry.note).trim().slice(0, 500) || null;
      // For a server that says nothing about versions (no ETag, no Last-Modified): fetch again after this many days.
      const refreshDays = entry.refreshDays == null ? null : Number(entry.refreshDays);
      if (refreshDays !== null && (!Number.isInteger(refreshDays) || refreshDays < 1 || refreshDays > 3650)) throw new ConfigError(`${label}.refreshDays must be a whole number of days, from 1 to 3650.`);
      for (const { relative, url, number } of expandFileEntry(entry, label)) {
        const file = path.resolve(source.root, ...relative.split("/"));
        let checksum = null;
        if (entry.checksum != null && entry.checksum !== false && !literal) checksum = httpUrl(new URL(String(entry.checksum).replaceAll("{n}", number ?? ""), url).href, `${label}.checksum`).href;
        // A file that lands in a source nested inside the one the entry names belongs to that inner source: it is
        // indexed there, and listed there. Both ways of writing the entry give the same item.
        const home = innermostSource(file, documentSources) || source;
        const homeRelative = home === source ? relative : path.relative(home.root, file).split(path.sep).join("/");
        items.push({
          id: `${home.id}/${homeRelative}`, kind: "file", source: home.id, relative: homeRelative, file, url, checksum, checksumHex, note, refreshDays, entry: index,
          // The names the file has under the sources around its own: what was recorded under one of them is its record.
          aliases: enclosingSources(file, documentSources).filter((candidate) => candidate !== home).map((candidate) => `${candidate.id}/${path.relative(candidate.root, file).split(path.sep).join("/")}`),
          // As the entry names it, when that is another source: for the checks.
          ...(home === source ? {} : { written: { source: sourceId, relative, id: `${sourceId}/${relative}`, suggested: insideFolder(String(entry.file), path.relative(realPathOrSelf(source.root), realPathOrSelf(home.root))) } }),
        });
      }
    } else {
      throw new ConfigError(`${label} needs "zim" (a name from the Kiwix catalogue), "map" (a region from maps.regions) or "file" (a file in a document source).`);
    }
    for (const candidate of item ? [item] : items) {
      if (ids.has(candidate.id)) throw new ConfigError(`${label}: "${candidate.id}" is listed twice.`);
      ids.add(candidate.id);
      downloads.push(candidate);
    }
  });
  return {
    downloads,
    kiwixCatalog: String(input.kiwixCatalog || "https://library.kiwix.org/catalog/v2").replace(/\/+$/, ""),
    geofabrikIndex: String(input.geofabrikIndex || "https://download.geofabrik.de/index-v1-nogeom.json"),
    indexAfterUpdate: input.indexAfterUpdate !== false,
    keepOldEditions: input.keepOldEditions === true,
    // Ask the system not to go to sleep while downloads run (macOS, and Linux with systemd).
    keepAwake: input.keepAwake !== false,
    // A download that would leave less than this free on its disk is not started; 0 switches the check off.
    minFreeGb: freeSpaceSetting(input.minFreeGb),
    ollamaRegistry: input.ollamaRegistry === false ? null : httpUrl(input.ollamaRegistry ?? "https://registry.ollama.ai", "library.ollamaRegistry").href.replace(/\/+$/, ""),
    stateFile: path.join(dataDir, "library.json"),
  };
}

/** Turn the parsed JSON of a config file into the normalized configuration object. */
export function normalizeConfig(raw, { configPath = null } = {}) {
  const input = asObject(raw, "The configuration");
  const baseDir = configPath ? path.dirname(configPath) : process.cwd();
  const dataDir = resolvePath(input.dataDir || "~/.local/share/arviro", baseDir);

  const sources = {};
  for (const [id, entry] of Object.entries(asObject(input.sources, "sources"))) {
    if (!SOURCE_ID.test(id)) throw new ConfigError(`Invalid source id "${id}": use lowercase letters, digits, "-" or "_".`);
    if (id === "maps") throw new ConfigError('The source id "maps" is reserved; configure map data under "maps".');
    sources[id] = documentSource(id, entry, baseDir);
  }
  linkNestedSources(Object.values(sources));

  const kiwixInput = asObject(input.kiwix, "kiwix");
  const zimDir = kiwixInput.zimDir ? resolvePath(kiwixInput.zimDir, baseDir) : null;
  const books = zimDir ? discoverBooks(zimDir) : [];
  const kiwixDescriptions = asObject(kiwixInput.descriptions, "kiwix.descriptions");
  const privateBooks = new Set((kiwixInput.private || []).map(String));
  // Keys that name no ZIM source (a book that is gone, or an id that changed when another book arrived): doctor warns about them.
  const bookIds = new Set(books.map((book) => book.sourceId));
  const staleKiwixKeys = [...new Set([...Object.keys(kiwixDescriptions), ...privateBooks])].filter((key) => !bookIds.has(key)).sort();
  for (const book of books) {
    if (!SOURCE_ID.test(book.sourceId)) throw new ConfigError(`Cannot derive a source id from ZIM file "${book.name}.zim".`);
    const existing = sources[book.sourceId];
    if (existing && existing.type !== "kiwix") throw new ConfigError(`Source id "${book.sourceId}" is used by both a document source and a ZIM file.`);
    if (existing) {
      existing.books.push(book);
      if (existing.language !== book.language) existing.language = null;
      continue;
    }
    sources[book.sourceId] = {
      id: book.sourceId,
      type: "kiwix",
      description: String(kiwixDescriptions[book.sourceId] || `Offline ${book.sourceId} (Kiwix)`),
      private: privateBooks.has(book.sourceId),
      books: [book],
      // The language of the books, from their names; a search in another language finds little in an encyclopedia.
      language: book.language,
    };
  }

  const mapsInput = asObject(input.maps, "maps");
  const regions = {};
  for (const [region, file] of Object.entries(asObject(mapsInput.regions, "maps.regions"))) {
    if (!SOURCE_ID.test(region)) throw new ConfigError(`Invalid map region id "${region}".`);
    regions[region] = resolvePath(file, baseDir);
  }
  if (Object.keys(regions).length) {
    sources.maps = {
      id: "maps",
      type: "maps",
      description: String(mapsInput.description || `OpenStreetMap places and amenities (${Object.keys(regions).join(", ")}), with distances`),
      private: mapsInput.private === true,
      regions,
    };
  }

  const embeddingInput = asObject(input.embedding, "embedding");
  const provider = embeddingInput.provider || "ollama";
  if (!["ollama", "none"].includes(provider)) throw new ConfigError('embedding.provider must be "ollama" or "none".');
  const embedding = {
    provider,
    url: String(embeddingInput.url || "http://127.0.0.1:11434").replace(/\/+$/, ""),
    model: provider === "none" ? "none" : String(embeddingInput.model || "qwen3-embedding:0.6b"),
    dimensions: Number(embeddingInput.dimensions || 512),
  };
  if (!Number.isInteger(embedding.dimensions) || embedding.dimensions < 1) throw new ConfigError("embedding.dimensions must be a positive whole number.");

  const serverInput = asObject(input.server, "server");
  const server = {
    host: String(serverInput.host || "127.0.0.1"),
    port: Number(serverInput.port ?? 8765),
    // authToken protects /mcp (all sources); publicToken protects /public/mcp.
    authToken: serverInput.authToken ? String(serverInput.authToken) : null,
    publicToken: serverInput.publicToken ? String(serverInput.publicToken) : null,
    allowedHosts: (serverInput.allowedHosts || []).map(String),
    allowedOrigins: (serverInput.allowedOrigins || []).map(String),
    // The admin page on /admin/; switch it off for a server that only serves MCP.
    admin: serverInput.admin !== false,
    // The chat page on /chat/ and /public/chat/, for whoever can reach the server; who that is follows from `host`.
    chatPage: serverInput.chatPage !== false,
    // An address of this computer's own network connections, with the server's port, is accepted as Host and as
    // the Origin of its own pages without being listed: the address differs on every network (a hotspot, a hotel).
    // Only when the server listens beyond loopback; a name still has to be listed.
    ownAddresses: serverInput.ownAddresses !== false,
  };
  if (!Number.isInteger(server.port) || server.port < 0 || server.port > 65535) throw new ConfigError("server.port must be a port number.");

  const toolsInput = asObject(input.tools, "tools");
  const tools = {
    pdftotext: toolPath(toolsInput.pdftotext, "pdftotext", baseDir),
    kiwixServe: toolPath(toolsInput.kiwixServe, "kiwix-serve", baseDir),
    osmium: toolPath(toolsInput.osmium, "osmium", baseDir),
  };

  const searchInput = asObject(input.search, "search");
  const expansions = (searchInput.queryExpansions || DEFAULT_QUERY_EXPANSIONS).map((item, index) => {
    const [pattern, add] = Array.isArray(item) ? item : [item?.pattern, item?.add];
    if (!pattern || !add) throw new ConfigError(`search.queryExpansions[${index}] needs a pattern and the terms to add.`);
    try { return { pattern: new RegExp(pattern, "u"), add: String(add) }; }
    catch (error) { throw new ConfigError(`search.queryExpansions[${index}] is not a valid regular expression: ${error.message}`); }
  });

  const chatInput = asObject(input.chat, "chat");
  const chat = {
    // The model for the chat tab; empty means "the first chat model Ollama has".
    model: String(chatInput.model || ""),
    // Ollama for the chat; by default the one of embedding.url.
    url: chatInput.url ? String(chatInput.url).replace(/\/+$/, "") : null,
    // A file with the system prompt; the default is examples/system-prompt.en.md in the package.
    systemPrompt: chatInput.systemPrompt ? resolvePath(chatInput.systemPrompt, baseDir) : null,
    // What the assistant calls itself in the prompt ({{assistantName}}); Arviro is the name of the software, not of the assistant.
    assistantName: String(chatInput.assistantName || "the assistant").trim().slice(0, 80) || "the assistant",
    numCtx: Number(chatInput.numCtx ?? 16_384),
    // Tokens the model may generate per answer (thinking included), and how long one answer may take.
    numPredict: Number(chatInput.numPredict ?? 8192),
    timeoutSeconds: Number(chatInput.timeoutSeconds ?? 600),
    // Tokens of thinking per round before Arviro stops it and asks for a search or an answer; 0 means no limit.
    thinkBudget: Number(chatInput.thinkBudget ?? 4000),
    // null leaves thinking to the model; false switches it off for models that can (Ollama's `think`); a level
    // name ("low", "high", "xhigh") is passed on as it is, for models that have levels.
    think: thinkSetting(chatInput.think, "chat.think"),
    maxRounds: Number(chatInput.maxRounds ?? 6),
    // A check round on the answer: "off", "not-found" (only after an answer that says something was not found) or "always".
    check: String(chatInput.check ?? "not-found"),
    // Thinking in the check round: on or off (unset: as chat.think) and its budget (unset: chat.thinkBudget).
    // Measured: without thinking the check gains less and the model does its checking in the answer.
    checkThink: thinkSetting(chatInput.checkThink, "chat.checkThink"),
    checkThinkBudget: chatInput.checkThinkBudget == null ? null : Number(chatInput.checkThinkBudget),
    // The writing step for a request to make something (a page, a script, a drawing): "off", or "auto" (a short
    // first round asks the model whether the user wants something made; if so it gathers first and writes in a round of its own).
    write: String(chatInput.write ?? "off"),
    // Thinking in the write round (unset: as chat.think), its budget (unset: chat.thinkBudget) and the tokens it may
    // generate (unset: chat.numPredict).
    writeThink: thinkSetting(chatInput.writeThink, "chat.writeThink"),
    writeThinkBudget: chatInput.writeThinkBudget == null ? null : Number(chatInput.writeThinkBudget),
    writeNumPredict: chatInput.writeNumPredict == null ? null : Number(chatInput.writeNumPredict),
    // The document source in which the conversations of a scope are saved ("all": the Chat tab and /v1; "public":
    // /public/v1), so that a later conversation can find them. Unset: that scope is not remembered.
    remember: rememberSetting(chatInput.remember, sources),
    // What the chat page calls each source, for its readers.
    sourceNames: sourceNamesSetting(chatInput.sourceNames),
    // The owner's home place, told to the model with the date and time (not in a conversation that searches the web).
    home: chatInput.home == null || String(chatInput.home).trim() === "" ? null : String(chatInput.home).split(/\s+/).filter(Boolean).join(" ").slice(0, 80),
  };
  if (!Number.isInteger(chat.numCtx) || chat.numCtx < 1024) throw new ConfigError("chat.numCtx must be a whole number of at least 1024.");
  if (!Number.isInteger(chat.numPredict) || chat.numPredict < 256) throw new ConfigError("chat.numPredict must be a whole number of at least 256.");
  if (!Number.isInteger(chat.timeoutSeconds) || chat.timeoutSeconds < 1) throw new ConfigError("chat.timeoutSeconds must be a whole number of seconds.");
  if (!Number.isInteger(chat.maxRounds) || chat.maxRounds < 1 || chat.maxRounds > 20) throw new ConfigError("chat.maxRounds must be a whole number from 1 to 20.");
  if (!["off", "not-found", "always"].includes(chat.check)) throw new ConfigError('chat.check must be "off", "not-found" or "always".');
  if (!Number.isInteger(chat.thinkBudget) || chat.thinkBudget < 0) throw new ConfigError("chat.thinkBudget must be a whole number of tokens, or 0 for no limit.");
  if (chat.checkThinkBudget === null) chat.checkThinkBudget = chat.thinkBudget;
  if (!Number.isInteger(chat.checkThinkBudget) || chat.checkThinkBudget < 0) throw new ConfigError("chat.checkThinkBudget must be a whole number of tokens, or 0 for no limit.");
  if (!["off", "auto"].includes(chat.write)) throw new ConfigError('chat.write must be "off" or "auto".');
  if (chat.writeThinkBudget === null) chat.writeThinkBudget = chat.thinkBudget;
  if (!Number.isInteger(chat.writeThinkBudget) || chat.writeThinkBudget < 0) throw new ConfigError("chat.writeThinkBudget must be a whole number of tokens, or 0 for no limit.");
  if (chat.writeNumPredict === null) chat.writeNumPredict = chat.numPredict;
  if (!Number.isInteger(chat.writeNumPredict) || chat.writeNumPredict < 256) throw new ConfigError("chat.writeNumPredict must be a whole number of at least 256.");

  const guardInput = asObject(input.guard, "guard");
  return {
    chat,
    web: webSetting(input.web, sources, dataDir),
    configPath,
    missing: false,
    dataDir,
    indexPath: path.join(dataDir, "index.sqlite"),
    sources,
    kiwix: {
      host: "127.0.0.1",
      port: Number(kiwixInput.port ?? 8767),
      urlRoot: "/kiwix",
      zimDir,
      books,
      staleKeys: staleKiwixKeys,
    },
    library: libraryConfig(asObject(input.library, "library"), { zimDir, regions, dataDir, sources }),
    embedding,
    server,
    tools,
    search: {
      minSemanticScore: Number(searchInput.minSemanticScore ?? 0.76),
      queryExpansions: expansions,
      // How large a passage of a document is, in characters. Another size cuts and embeds every document anew.
      passageChars: passageCharsSetting(searchInput.passageChars),
    },
    read: {
      maxChars: Number(asObject(input.read, "read").maxChars ?? 12_000),
    },
    guard: {
      windowMs: Number(guardInput.windowMs ?? 60_000),
      maxCallsPerWindow: Number(guardInput.maxCallsPerWindow ?? 20),
      maxCallsTotal: Number(guardInput.maxCallsTotal ?? 120),
    },
  };
}

/**
 * Read the config file given explicitly, by $ARVIRO_CONFIG, or at the default location.
 * With `allowMissing`, a file that does not exist gives the default configuration, marked `missing`,
 * so that the server can start and the admin page can create the file.
 */
export function loadConfig(explicitPath = null, { allowMissing = false } = {}) {
  const configPath = path.resolve(expandHome(explicitPath || process.env.ARVIRO_CONFIG || DEFAULT_CONFIG_PATH));
  let text;
  try { text = fs.readFileSync(configPath, "utf8"); }
  catch {
    if (allowMissing) return { ...normalizeConfig({}, { configPath }), missing: true };
    throw new ConfigError(`No configuration file at ${configPath}. Copy arviro.config.example.json there and edit it, pass --config <file>, or start "arviro serve" and open its admin page.`);
  }
  let raw;
  try { raw = JSON.parse(text); }
  catch (error) { throw new ConfigError(`${configPath} is not valid JSON: ${error.message}`); }
  return normalizeConfig(raw, { configPath });
}

/** Sources visible in a scope: "all" (default) or "public" (no private sources). */
export function sourcesInScope(config, scope = "all") {
  return Object.values(config.sources).filter((source) => scope !== "public" || !source.private);
}
