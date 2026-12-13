// The web as a source (web.search): a search through a search service the owner runs (SearXNG), and reading a
// page that such a search returned. It is the one part of Arviro that reaches outside the computer for content,
// so it is off unless the owner switches it on, and a conversation only gets it when its reader asks for it.
//
// What keeps it in hand:
// - only a link that a web search returned can be read, so a page cannot make the model fetch an address of its
//   choosing (and carry something of the library out in it);
// - a page is fetched from a public address only: an address of this computer or of the home network is refused
//   at the moment the connection is made, also after a redirect;
// - a page is read as text, up to a size, within a time; anything else is refused in words;
// - without a connection the search fails at once for a while, so the chat goes on from the library.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { TOOL_SEARCH } from "./names.js";
import { elementText, htmlToText, numberedLines, ServiceError, stripTags, UserInputError } from "./text.js";

export const WEB_SOURCE = "web";
// What a website sees of the reader: the name of the program, nothing about its owner.
const USER_AGENT = "arviro (a personal library assistant; reads a page when its user asks)";
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const PAGE_TIMEOUT_MS = 12_000;
// How long a link of a search can be read, and how many are kept.
const LINK_MINUTES = 60;
const MAX_LINKS = 400;
// After a failed search the next ones fail at once for this long: no reader waits twice for a missing connection.
const DOWN_SECONDS = 60;
const MAX_PAGES_KEPT = 8;
const MAX_URL_CHARS = 1000;
const TEXT_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

const OFFLINE = "The web cannot be searched right now (no connection, or the search service does not answer). Answer from the library, and say that the web could not be searched.";
const NOT_A_LINK = `Use only a link returned by a ${TOOL_SEARCH} of the source "${WEB_SOURCE}" in this conversation.`;

// Addresses that are not the public internet: this computer, private networks, link-local, shared, test and
// multicast ranges.
const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) NOT_PUBLIC.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 127], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) NOT_PUBLIC.addSubnet(address, prefix, "ipv6");

/** Whether an IP address is one of the public internet. */
export function isPublicAddress(address) {
  const text = String(address || "");
  const family = net.isIP(text);
  if (family === 4) return !NOT_PUBLIC.check(text, "ipv4");
  if (family !== 6) return false;
  // An IPv4 address written as IPv6 ("::ffff:192.168.1.1") is judged as the IPv4 address it is; in its other
  // spelling ("::ffff:c0a8:101") it is refused, since nothing on the web is reached by that.
  if (text.toLowerCase().startsWith("::ffff:")) {
    const mapped = text.slice(7);
    return net.isIP(mapped) === 4 && !NOT_PUBLIC.check(mapped, "ipv4");
  }
  return !NOT_PUBLIC.check(text, "ipv6");
}

/** A URL of the web, as a URL object, or null. */
function webUrl(value) {
  if (typeof value !== "string" || value.length > MAX_URL_CHARS) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return url;
}

/**
 * GET a URL and return { status, type, charset, body (Buffer), location, cut }.
 * `allowAddress` judges every address the host name resolves to at the moment of connecting; a refused address
 * ends the request, so a name that changes its address between a check and the connection gains nothing.
 */
function get(url, { allowAddress, timeoutMs, maxBytes, accept }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    if (allowAddress && net.isIP(host) && !allowAddress(host)) return reject(new UserInputError("This link leads to an address that is not on the public web; it cannot be read."));
    const lookup = (hostname, options, callback) => {
      dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error);
        if (allowAddress && (!addresses.length || addresses.some((item) => !allowAddress(item.address)))) {
          return callback(Object.assign(new Error("address refused"), { code: "EADDRREFUSED", refused: true }));
        }
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
      });
    };
    const client = url.protocol === "https:" ? https : http;
    const request = client.get(url, { lookup, headers: { "user-agent": USER_AGENT, accept, "accept-encoding": "gzip, br" }, timeout: timeoutMs, agent: false }, (response) => {
      const status = response.statusCode || 0;
      const [type = "", ...parameters] = String(response.headers["content-type"] || "").split(";").map((part) => part.trim().toLowerCase());
      const charset = parameters.find((part) => part.startsWith("charset="))?.slice(8).replaceAll("\"", "") || null;
      const head = { status, type, charset, location: response.headers.location ? String(response.headers.location) : null };
      // A redirect or an answer that is not text needs no body.
      if (status >= 300 || (accept !== "application/json" && !TEXT_TYPES.has(type))) { response.destroy(); return resolve({ ...head, body: Buffer.alloc(0), cut: false }); }
      const encoding = String(response.headers["content-encoding"] || "").toLowerCase();
      const stream = encoding === "gzip" ? response.pipe(zlib.createGunzip()) : encoding === "br" ? response.pipe(zlib.createBrotliDecompress()) : encoding === "deflate" ? response.pipe(zlib.createInflate()) : response;
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (cut) => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        response.destroy();
        resolve({ ...head, body: Buffer.concat(chunks), cut });
      };
      stream.on("data", (chunk) => {
        if (done) return;
        const room = maxBytes - size;
        if (chunk.length >= room) { chunks.push(chunk.subarray(0, room)); size = maxBytes; return finish(true); }
        chunks.push(chunk);
        size += chunk.length;
      });
      stream.on("end", () => finish(false));
      // A page that breaks off is read as far as it came.
      stream.on("error", () => finish(true));
      response.on("error", () => finish(true));
    });
    // The whole exchange has one deadline; the socket timeout alone would let a slow drip go on.
    const deadline = setTimeout(() => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
    request.on("timeout", () => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    request.on("error", (error) => { clearTimeout(deadline); reject(error); });
    request.on("close", () => clearTimeout(deadline));
  });
}

function decode(body, charset) {
  try { return new TextDecoder(charset || "utf-8").decode(body); } catch { return new TextDecoder("utf-8").decode(body); }
}

/** The results of a SearXNG search (`format=json`): [{ title, url, snippet }], web links only. */
export function parseSearxng(text, limit = 5) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || !Array.isArray(data.results)) return null;
  const found = [];
  const seen = new Set();
  for (const item of data.results) {
    if (found.length >= limit) break;
    const url = webUrl(item?.url);
    if (!url || seen.has(url.href)) continue;
    seen.add(url.href);
    found.push({ title: String(item.title || url.hostname).replace(/\s+/g, " ").trim().slice(0, 200), url: url.href, snippet: String(item.content || "").replace(/\s+/g, " ").trim().slice(0, 600) });
  }
  return found;
}

/**
 * @param {object} options
 * @param {{ search: false|"searxng", url: string|null, managed: boolean, timeoutSeconds: number }} options.web  config.web
 * @param {{ url: string, ensure(): Promise<void> }} [options.service]  Arviro's own search service (searxng.js), when
 *   the owner has none of his own (`web.managed`); it is started when a search needs it
 * @param {(address: string) => boolean} [options.allowAddress]  which addresses a page may be read from (tests)
 * @param {() => number} [options.now]
 * @param {number} [options.pageTimeoutMs]  how long fetching a page may take (tests)
 */
export function createWeb({ web, service = null, log = () => {}, allowAddress = isPublicAddress, now = Date.now, pageTimeoutMs = PAGE_TIMEOUT_MS }) {
  const enabled = Boolean(web?.search);
  // The links the searches returned, with the time until which each can be read.
  const links = new Map();
  const pages = new Map();
  let downUntil = 0;

  function keep(url) {
    links.delete(url);
    links.set(url, now() + LINK_MINUTES * 60_000);
    for (const [key, until] of links) {
      if (links.size <= MAX_LINKS && until > now()) break;
      links.delete(key);
    }
  }

  /** Search the web. Returns [{ title, url, snippet }]. */
  async function search(query, { limit = 5 } = {}) {
    if (!enabled) throw new UserInputError("The web is not a source of this library.");
    if (now() < downUntil) throw new ServiceError(OFFLINE);
    let found = null;
    try {
      if (web.managed) {
        if (!service) throw new Error("the web search service is not set up");
        await service.ensure();
      }
      const url = new URL(`${web.managed ? service.url : web.url}/search`);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      // The search service is the owner's own, at an address of the owner's choosing.
      const response = await get(url, { allowAddress: null, timeoutMs: web.timeoutSeconds * 1000, maxBytes: MAX_SEARCH_BYTES, accept: "application/json" });
      if (response.status !== 200) throw new Error(`the search service answered ${response.status}${response.status === 403 ? " (is the json format switched on in its settings?)" : ""}`);
      found = parseSearxng(decode(response.body, response.charset), limit);
      if (!found) throw new Error("the search service did not answer with results in JSON");
    } catch (error) {
      log(`web search failed: ${error.message}`);
      downUntil = now() + DOWN_SECONDS * 1000;
      throw new ServiceError(OFFLINE);
    }
    for (const item of found) keep(item.url);
    return found;
  }

  /** The text of a page: { title, lines, cut }, fetched once and kept for a while. */
  async function page(link) {
    const kept = pages.get(link);
    if (kept && kept.until > now()) return kept;
    let url = webUrl(link);
    let response = null;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        response = await get(url, { allowAddress, timeoutMs: pageTimeoutMs, maxBytes: MAX_PAGE_BYTES, accept: "text/html, text/plain;q=0.8" });
        if (response.status < 300 || response.status >= 400 || !response.location) break;
        // A redirect is followed to another page of the web, never elsewhere.
        const next = (() => { try { return webUrl(new URL(response.location, url).href); } catch { return null; } })();
        if (!next || hop === MAX_REDIRECTS) throw new UserInputError("This link leads on to a place that cannot be read.");
        url = next;
      }
    } catch (error) {
      if (error instanceof UserInputError) throw error;
      if (error.refused) throw new UserInputError("This link leads to an address that is not on the public web; it cannot be read.");
      log(`web page failed: ${error.code || error.message}`);
      throw new ServiceError("This page could not be fetched (no connection, or the site does not answer). Use what the search result says, or another result.");
    }
    if (response.status !== 200) throw new ServiceError(`This page could not be read: the site answered ${response.status}. Use what the search result says, or another result.`);
    if (!TEXT_TYPES.has(response.type)) throw new UserInputError("This link is not a web page with text (a PDF, a picture or another file); it cannot be read here. Use another result.");
    const text = decode(response.body, response.charset);
    const html = response.type !== "text/plain";
    const title = html ? stripTags(elementText(text, "title") || "").replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const lines = (html ? htmlToText(elementText(text, "body") ?? text) : text).split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    const result = { title: title || url.hostname, lines, cut: response.cut, until: now() + LINK_MINUTES * 60_000 };
    pages.set(link, result);
    while (pages.size > MAX_PAGES_KEPT) pages.delete(pages.keys().next().value);
    return result;
  }

  /** Read a page a search returned, as numbered lines. */
  async function read(link, { offset = 1, limit = 120, maxChars = 12_000 } = {}) {
    if (!enabled) throw new UserInputError("The web is not a source of this library.");
    if (typeof link !== "string" || !webUrl(link) || !(links.get(link) > now())) throw new UserInputError(NOT_A_LINK);
    const { title, lines, cut } = await page(link);
    const part = numberedLines(lines, offset, limit, maxChars);
    const output = [`source: ${WEB_SOURCE}`, `path: ${link}`, `title: ${title}`];
    if (!part.rows.length) output.push(`No lines at offset ${offset}; the page has ${lines.length} lines.`);
    else output.push(`lines: ${part.first}-${part.last} of ${lines.length}`, ...part.rows);
    if (part.rows.length && part.next) output.push(`more: continue with offset ${part.next}`);
    else if (cut) output.push("The page is longer than what could be fetched; this is its beginning.");
    return { text: output.join("\n"), totalLines: lines.length, title };
  }

  return { enabled, search, read };
}
