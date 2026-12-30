// Shared test fixtures: a small library on disk, stand-ins for external programs, and a fake kiwix-serve.
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { normalizeConfig } from "../src/config.js";
import { PREFIX } from "../src/embeddings.js";

// A picture of one red pixel, as base64: the photo of the tests (src/images.js).
export const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4IScHAAK2AQU0pnWqAAAAAElFTkSuQmCC";
export const WIKIPEDIA_BOOK = "wikipedia_nl_all_nopic_2026-04";
export const WIKIVOYAGE_BOOK = "wikivoyage_nl_all_maxi_2026-09";

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

const FIRST_AID = `# First aid at home

Keep a first aid kit in the house. It should contain bandages, sterile dressings and disposable gloves.

## Bleeding

Press firmly on a bleeding wound with a clean dressing and raise the limb.

## Burns

Cool a burn with lukewarm running water for at least ten minutes.
`;

const OPL = [
  "n1 v1 dV c0 t i0 u Tplace=town,name=Testdorp x5.1000000 y52.3000000",
  "n2 v1 dV c0 t i0 u Tamenity=hospital,name=Streekziekenhuis%20%Testdorp x5.1100000 y52.3050000",
  "n3 v1 dV c0 t i0 u Tamenity=hospital,name=Ver%20%Hospitaal x6.9000000 y53.2000000",
  "n4 v1 dV c0 t i0 u Tamenity=pharmacy,name=Apotheek%20%Centrum x5.1010000 y52.3010000",
  "n5 v1 dV c0 t i0 u Tplace=village,name=Anderdorp x5.5000000 y52.5000000",
  "n6 v1 dV c0 t i0 u Tamenity=hospital,name=Ziekenhuis%20%Anderdorp x5.5050000 y52.5010000",
  "n7 v1 dV c0 t i0 u Thighway=crossing x5.2 y52.2",
  // A hamlet whose name is a category word: must not be taken for the place in "pharmacy near the station of Testdorp".
  "n8 v1 dV c0 t i0 u Tplace=hamlet,name=Het%20%Station x6.5000000 y53.6000000",
  "n9 v1 dV c0 t i0 u Tamenity=pharmacy,name=Apotheek%20%Station x6.5010000 y53.6010000",
].join("\n");

/**
 * Create a temporary library. Returns the paths and a `cleanup` function.
 * Layout: library/ (public documents), wiki/ (private documents), zim/ (empty ZIM files), maps/.
 */
export function makeFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arviro-test-")));
  const library = path.join(root, "library");
  write(path.join(library, "manuals/first-aid.md"), FIRST_AID);
  write(path.join(library, "manuals/water.txt"), "Drinking water\n\nBoil water for one minute to make it safe to drink. Store ten litres per person.\n");
  write(path.join(library, "guides/documents/emergency-guide.pdf"), "%PDF-1.4 placeholder");
  write(path.join(library, "guides/text/emergency-guide.txt"), "Emergency guide, page one. Keep a battery radio and a torch ready.\n\fPage two explains evacuation routes and the emergency meeting point.\n");
  write(path.join(library, "manuals/checklist.pdf"), "%PDF-1.4 placeholder without a text copy");
  write(path.join(library, "web/standalone.html"), "<html><body><h1>Storm</h1><p>Close shutters &amp; windows during a storm warning.</p></body></html>");
  write(path.join(library, "web/twin.html"), "<html><body><p>Twin page about candles.</p></body></html>");
  write(path.join(library, "web/twin.txt"), "Twin page about candles and matches for a power outage.\n");
  write(path.join(library, ".hidden/secret.md"), "# Hidden\n\nThis hidden file about bandages must never be indexed.\n");
  write(path.join(library, "vendor/ignored.md"), "# Vendor\n\nBundled third party text about bandages that is excluded.\n");
  write(path.join(root, "outside/secret.txt"), "Outside the library: must stay unreadable.\n");

  const wiki = path.join(root, "wiki");
  write(path.join(wiki, "family/grandmother.md"), "# Grandmother Anna\n\nAnna was born in Utrecht and kept a diary about the family bakery.\n");

  const zimDir = path.join(root, "zim");
  for (const name of [`${WIKIPEDIA_BOOK}.zim`, "wikipedia_nl_all_nopic_2025-01.zim", `${WIKIVOYAGE_BOOK}.zim`]) write(path.join(zimDir, name), "");

  write(path.join(root, "maps/test.osm.pbf"), "placeholder");
  write(path.join(root, "maps/test.opl"), `${OPL}\n`);
  // Stand-ins for osmium and pdftotext.
  write(path.join(root, "bin/osmium"), `#!/bin/sh\ncat "${path.join(root, "maps/test.opl")}"\n`, 0o755);
  write(path.join(root, "bin/pdftotext"), [
    "#!/bin/sh",
    "# Stand-in for pdftotext: every PDF has five pages.",
    "first=1; last=5",
    'while [ $# -gt 0 ]; do case "$1" in -f) first=$2; shift 2;; -l) last=$2; shift 2;; *) shift;; esac; done',
    'if [ "$first" -gt 5 ]; then echo "Command Line Error: Wrong page range given: the first page ($first) can not be after the last page (5)." >&2; exit 99; fi',
    '[ "$last" -gt 5 ] && last=5',
    "page=$first",
    'while [ "$page" -le "$last" ]; do printf "Checklist page %s: torch, radio and spare batteries\\n   item      one\\n\\n\\f" "$page"; page=$((page + 1)); done',
    "",
  ].join("\n"), 0o755);
  // A pdftotext that fails the way the real one does on a damaged file: its message contains the file path.
  write(path.join(root, "bin/pdftotext-broken"), [
    "#!/bin/sh",
    'for last; do :; done',
    'echo "Syntax Error: Could not read $*" >&2',
    "exit 1",
    "",
  ].join("\n"), 0o755);

  return { root, library, wiki, zimDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A normalized configuration for the fixture. Embeddings are off unless overridden. */
export function fixtureConfig(fixture, overrides = {}) {
  return normalizeConfig({
    dataDir: path.join(fixture.root, "data"),
    sources: {
      library: {
        path: fixture.library,
        description: "Test library",
        routes: [{ prefix: "manuals", terms: ["first aid", "bandage", "medical"] }],
        expandQueries: true,
      },
      wiki: { path: fixture.wiki, description: "Private notes", private: true },
    },
    kiwix: { zimDir: fixture.zimDir, port: 1 },
    maps: { regions: { test: path.join(fixture.root, "maps/test.osm.pbf") } },
    embedding: { provider: "none" },
    server: { port: 0 },
    tools: { osmium: path.join(fixture.root, "bin/osmium"), pdftotext: path.join(fixture.root, "bin/pdftotext"), kiwixServe: false },
    ...overrides,
  });
}

/**
 * An embedder that maps texts to "concept" vectors, so that different words can mean the same thing.
 * Texts sharing a concept have cosine similarity 1; unrelated texts 0.
 * Two extra dimensions keep a query without any concept unrelated to documents without any concept.
 */
export function conceptEmbedder(concepts) {
  return {
    enabled: true,
    model: "test-concepts",
    async embed(inputs, prefix) {
      return inputs.map((input) => {
        const lower = input.toLowerCase();
        const vector = concepts.map((words) => words.some((word) => lower.includes(word)) ? 1 : 0);
        const none = vector.some(Boolean) ? 0 : 1;
        return [...vector, prefix === PREFIX.query ? none : 0, prefix === PREFIX.query ? 0 : none];
      });
    },
  };
}

/**
 * A stand-in for library.kiwix.org, download.kiwix.org and download.geofabrik.de, for the library manager
 * and the admin page. Call `start()` before use. Flags on the returned object change its behaviour:
 * `canonicalFails`, `ignoreRange`, `meta4Missing`, and `map` (the bytes and date of the map extract).
 */
export function startFakeDownloads() {
  const NEW_WIKIPEDIA = "wikipedia_nl_all_nopic_2026-09";
  const ZIM_BYTES = crypto.randomBytes(300_000);
  const hash = (algorithm, buffer) => crypto.createHash(algorithm).update(buffer).digest("hex");
  const remote = {
    NEW_WIKIPEDIA,
    ZIM_BYTES,
    map: { bytes: Buffer.from("map extract, version one"), modified: "Wed, 01 Apr 2026 06:00:00 GMT" },
    canonicalFails: false,
    mapFailures: 0,
    ignoreRange: false,
    meta4Missing: false,
    // Documents a website publishes, for "file" downloads: path -> { bytes, modified, etag }.
    docs: {
      "/docs/guide.pdf": { bytes: Buffer.from("%PDF-1.4 guide, first edition"), modified: "Mon, 02 Mar 2026 10:00:00 GMT", etag: '"guide-1"' },
      // Like a document repository that breaks on HEAD but serves GET: the check falls back to a GET of the first byte.
      "/docs/pinned.pdf": { bytes: Buffer.from("%PDF-1.4 pinned edition"), modified: "Mon, 02 Mar 2026 10:00:00 GMT", etag: '"pinned-1"', headFails: true },
      "/docs/part-01.pdf": { bytes: Buffer.from("%PDF-1.4 part one"), etag: '"p1"' },
      "/docs/part-02.pdf": { bytes: Buffer.from("%PDF-1.4 part two"), etag: '"p2"' },
      "/docs/part-03.pdf": { bytes: Buffer.from("%PDF-1.4 part three"), etag: '"p3"' },
      // A help page of a website: every request renders it anew with another length, HEAD is refused, Range is ignored.
      "/docs/dynamic.html": { bytes: Buffer.from("<html><body><p>Reset the router with the button.</p></body></html>"), dynamic: true, renders: 0 },
      // Sent gzipped, so its Content-Length is not the size of the file.
      "/docs/zipped.html": { bytes: Buffer.from(`<html><body>${"<p>Compressible text.</p>".repeat(200)}</body></html>`), gzip: true, etag: '"z1"' },
      // The connection breaks halfway, every time.
      "/docs/broken.pdf": { bytes: Buffer.from("%PDF-1.4 this one never arrives whole"), broken: true },
    },
    requests: [],
    server: null,
    url: "",
  };

  // As the real catalogue lists books: the name without the flavour, the flavour apart, and the flavour in the file name.
  const entry = (flavour, file, length) => `  <entry>
    <id>urn:uuid:${flavour}</id>
    <title>Wikipedia</title>
    <updated>2026-09-15T00:00:00Z</updated>
    <summary>Dutch Wikipedia &amp; more (${flavour})</summary>
    <language>nld</language>
    <name>wikipedia_nl_all</name>
    <flavour>${flavour}</flavour>
    <category>wikipedia</category>
    <tags>wikipedia;_category:wikipedia;_pictures:no;_videos:no;_details:yes;_ftindex:yes</tags>
    <articleCount>3078764</articleCount>
    <mediaCount>63304</mediaCount>
    <link rel="http://opds-spec.org/image/thumbnail" href="/catalog/v2/illustration/${flavour}/?size=48" type="image/png;width=48;height=48;scale=1"/>
    <link type="text/html" href="/content/${file}" />
    <link rel="http://opds-spec.org/acquisition/open-access" type="application/x-zim" href="${remote.base}/zim/wikipedia/${file}.zim.meta4" length="${length}" />
    <author><name>Wikipedia</name></author>
    <publisher><name>Kiwix</name></publisher>
    <dc:issued>2026-09-15T00:00:00Z</dc:issued>
  </entry>`;
  remote.catalogFeed = (base) => {
    remote.base = base;
    return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:dc="http://purl.org/dc/terms/">
  <id>12345678-90ab-cdef-1234-567890abcdef</id>
${entry("maxi", "wikipedia_nl_all_maxi_2026-09", 5_000_000_000)}
${entry("nopic", NEW_WIKIPEDIA, ZIM_BYTES.length)}
</feed>`;
  };

  remote.meta4 = (base) => `<?xml version="1.0" encoding="UTF-8"?>
<metalink xmlns="urn:ietf:params:xml:ns:metalink">
  <generator>MirrorBrain/2.19.0</generator>
  <origin dynamic="true">${base}/zim/wikipedia/${NEW_WIKIPEDIA}.zim.meta4</origin>
  <file name="${NEW_WIKIPEDIA}.zim">
    <size>${ZIM_BYTES.length}</size>
    <hash type="md5">${hash("md5", ZIM_BYTES)}</hash>
    <hash type="sha-1">${hash("sha1", ZIM_BYTES)}</hash>
    <hash type="sha-256">${hash("sha256", ZIM_BYTES)}</hash>
    <url location="nl" priority="1">${base}/mirror/${NEW_WIKIPEDIA}.zim</url>
    <url location="de" priority="2">${base}/zim/wikipedia/${NEW_WIKIPEDIA}.zim</url>
  </file>
</metalink>`;

  const geofabrikIndex = () => JSON.stringify({ type: "FeatureCollection", features: [
    { type: "Feature", properties: { id: "europe", name: "Europe", urls: { pbf: `${remote.url}/europe-latest.osm.pbf` } } },
    { type: "Feature", properties: { id: "europe/testland", parent: "europe", name: "Testland", urls: { pbf: `${remote.url}/europe/testland-latest.osm.pbf`, bz2: "x" } } },
    { type: "Feature", properties: { id: "europe/nowhere", parent: "europe", name: "Nowhere" } },
  ] });

  function sendBytes(req, res, buffer, extraHeaders = {}) {
    const range = remote.ignoreRange ? null : req.headers.range?.match(/^bytes=(\d+)-$/);
    const start = range ? Number(range[1]) : 0;
    if (start > 0 && start >= buffer.length) { res.writeHead(416, { "content-range": `bytes */${buffer.length}` }); return res.end(); }
    const body = buffer.subarray(start);
    res.writeHead(start ? 206 : 200, {
      "content-type": "application/octet-stream",
      "content-length": body.length,
      ...(start ? { "content-range": `bytes ${start}-${buffer.length - 1}/${buffer.length}` } : {}),
      ...extraHeaders,
    });
    if (req.method === "HEAD") return res.end();
    res.end(body);
  }

  remote.start = async () => {
    remote.server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://localhost");
      remote.requests.push(`${req.method} ${url.pathname}${url.search}${req.headers.range ? ` range=${req.headers.range}` : ""}`);
      const text = (status, body, type = "text/plain") => { res.writeHead(status, { "content-type": type }); res.end(body); };
      if (url.pathname === "/catalog/v2/entries") {
        // Like the real catalogue: the name filter matches the name without the flavour, and nothing else.
        const name = url.searchParams.get("name");
        const query = (url.searchParams.get("q") || "").toLowerCase();
        if ((name && name !== "wikipedia_nl_all") || (query && !"wikipedia dutch".includes(query))) return text(200, '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>', "application/atom+xml");
        return text(200, remote.catalogFeed(remote.url), "application/atom+xml");
      }
      if (url.pathname === "/geofabrik/index-v1-nogeom.json") return text(200, geofabrikIndex(), "application/json");
      if (url.pathname === `/zim/wikipedia/${NEW_WIKIPEDIA}.zim.meta4`) return remote.meta4Missing ? text(404, "gone") : text(200, remote.meta4(remote.url), "application/metalink4+xml");
      if (url.pathname === `/zim/wikipedia/${NEW_WIKIPEDIA}.zim`) return remote.canonicalFails ? text(503, "busy") : sendBytes(req, res, ZIM_BYTES);
      if (url.pathname === `/mirror/${NEW_WIKIPEDIA}.zim`) return sendBytes(req, res, ZIM_BYTES);
      // `mapFailures`: this many requests for the map extract are answered as by a server that is down for a moment.
      if (url.pathname === "/europe/testland-latest.osm.pbf" && remote.mapFailures > 0) { remote.mapFailures -= 1; return text(503, "busy"); }
      if (url.pathname === "/europe/testland-latest.osm.pbf") return sendBytes(req, res, remote.map.bytes, { "last-modified": remote.map.modified });
      if (url.pathname === "/europe/testland-latest.osm.pbf.md5") return text(200, `${hash("md5", remote.map.bytes)}  testland-latest.osm.pbf\n`);
      const doc = remote.docs[url.pathname];
      if (doc && doc.headFails && req.method === "HEAD") return text(500, "Internal Server Error");
      if (doc?.dynamic) {
        if (req.method === "HEAD") return text(404, "not found");
        doc.renders += 1;
        const body = Buffer.concat([doc.bytes, Buffer.from(`<!-- render ${"x".repeat(doc.renders)} -->`)]);
        res.writeHead(200, { "content-type": "text/html", "content-length": body.length });
        return res.end(body);
      }
      if (doc?.gzip) {
        const body = zlib.gzipSync(doc.bytes);
        res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "content-length": body.length, etag: doc.etag });
        return res.end(req.method === "HEAD" ? undefined : body);
      }
      if (doc?.broken && req.method !== "HEAD") {
        res.writeHead(200, { "content-type": "application/pdf", "content-length": doc.bytes.length });
        res.write(doc.bytes.subarray(0, 10));
        return setTimeout(() => res.destroy(), 20);
      }
      if (doc) return sendBytes(req, res, doc.bytes, { ...(doc.modified ? { "last-modified": doc.modified } : {}), ...(doc.etag ? { etag: doc.etag } : {}) });
      const checksumOf = url.pathname.match(/^(.*)\.sha256$/);
      if (checksumOf && remote.docs[checksumOf[1]]) return text(200, `${hash("sha256", remote.docs[checksumOf[1]].bytes)}  ${path.basename(checksumOf[1])}\n`);
      text(404, "not found");
    });
    await new Promise((resolve) => remote.server.listen(0, "127.0.0.1", resolve));
    remote.url = `http://127.0.0.1:${remote.server.address().port}`;
  };
  remote.close = () => new Promise((resolve) => { remote.server.close(resolve); remote.server.closeAllConnections(); });
  return remote;
}

export const MDWIKI_BOOK = "mdwiki_en_all_maxi_2026-09";

const ARTICLES = {
  [`/kiwix/content/${MDWIKI_BOOK}/Dehydration`]: { title: "Dehydration", snippet: "Dehydration in children: signs are a dry mouth and few wet nappies. First aid: give fluids." },
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Gregor_Kobel`]: { title: "Gregor Kobel", snippet: "Gregor Kobel is een Zwitsers <b>voetballer</b> die als doelman speelt." },
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Gouda`]: { title: "Gouda", snippet: "Gouda is een stad en gemeente in Zuid-Holland." },
  [`/kiwix/content/${WIKIVOYAGE_BOOK}/Gouda`]: { title: "Gouda", snippet: "Gouda is een stad met een bekende kaasmarkt." },
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Once_Upon_a_Time..._in_Hollywood`]: { title: "Once Upon a Time... in Hollywood", snippet: "Once Upon a Time... in Hollywood is een film uit 2019." },
};

const refresh = (title, target) => `<html><head><title>${title}</title><meta http-equiv="refresh" content="0;URL='${target}'" /></head><body><h1>${title}</h1></body></html>`;
// Pages that are served but not found by the stand-in's search: redirects written as pages, as a book made from a
// wiki holds them, and what they lead to.
const PAGES = {
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Zuurdesembrood`]: refresh("Zuurdesembrood", "./Brood#Zuurdesembroden"),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Brood`]: "<html><head><title>Brood</title></head><body><h1>Brood</h1><p>Brood wordt gebakken van meel en water.</p><h2 id=\"Zuurdesembroden\"><span>Zuurdesembroden</span></h2><p>Voed de starter met 50 gram meel.</p></body></html>",
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Desem`]: refresh("Desem", "Zuurdesembrood"),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Kring_A`]: refresh("Kring A", "./Kring_B"),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Kring_B`]: refresh("Kring B", "./Kring_A"),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Naar_buiten`]: refresh("Naar buiten", "http://example.org/elders"),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Naar_ander_boek`]: refresh("Naar ander boek", `../${MDWIKI_BOOK}/Dehydration`),
  [`/kiwix/content/${WIKIPEDIA_BOOK}/Naar_niets`]: refresh("Naar niets", "./Bestaat_niet"),
};

/** A minimal stand-in for kiwix-serve with a few articles. Returns { port, requests, close }. */
export async function startFakeKiwix() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    requests.push(url.pathname + url.search);
    const book = url.searchParams.get("content");
    if (url.pathname === "/kiwix/search") {
      const pattern = (url.searchParams.get("pattern") || "").toLowerCase();
      const items = Object.entries(ARTICLES)
        .filter(([link, article]) => link.includes(`/${book}/`) && `${article.title} ${article.snippet}`.toLowerCase().includes(pattern))
        .map(([link, article]) => `<item><title>${article.title}</title><link>${link}</link><description>...${article.snippet}...</description><book><title>Book</title></book></item>`);
      res.writeHead(200, { "content-type": "application/rss+xml" });
      return res.end(`<?xml version="1.0"?><rss><channel><title>Search</title>${items.join("")}</channel></rss>`);
    }
    if (url.pathname === "/kiwix/suggest") {
      const term = (url.searchParams.get("term") || "").toLowerCase();
      const items = Object.entries(ARTICLES)
        .filter(([link, article]) => link.includes(`/${book}/`) && article.title.toLowerCase().split(" ").some((word) => word.startsWith(term)))
        .map(([link, article]) => ({ value: article.title, label: article.title, kind: "path", path: link.split("/").at(-1) }));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify([...items, { value: term, label: "containing", kind: "pattern" }]));
    }
    // A redirect of the wiki that the book holds as a small page, and the page it leads to.
    const page = PAGES[decodeURIComponent(url.pathname)];
    if (page) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page);
    }
    const article = ARTICLES[decodeURIComponent(url.pathname)];
    if (article) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<html><head><title>${article.title}</title></head><body><h1>${article.title}</h1><p>${article.snippet}</p><p>Tweede alinea.</p></body></html>`);
    }
    // A book can hold files that are not articles: a PDF behind a list of titles, a picture.
    const file = { [`/kiwix/content/${WIKIPEDIA_BOOK}/manuals/first-aid.pdf`]: "application/pdf", [`/kiwix/content/${WIKIPEDIA_BOOK}/pictures/splint.png`]: "image/png" }[decodeURIComponent(url.pathname)];
    if (file) {
      res.writeHead(200, { "content-type": file });
      return res.end(Buffer.from("%PDF-1.5\n\u0000\u0001\u00ff binary", "latin1"));
    }
    if ([WIKIPEDIA_BOOK, WIKIVOYAGE_BOOK, MDWIKI_BOOK].some((name) => url.pathname === `/kiwix/content/${name}`)) {
      res.writeHead(302, { location: `${url.pathname}/Hoofdpagina` });
      return res.end();
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

/**
 * A stand-in for download.kiwix.org's kiwix-tools release folder: a listing with archives for every platform,
 * all served as the same tar.gz, in which kiwix-serve is a small script that prints its version.
 */
export function startFakeKiwixTools() {
  const { spawnSync } = childProcess;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "arviro-kiwix-tools-"));
  const folder = "kiwix-tools_linux-x86_64-3.10.0";
  write(path.join(stage, folder, "kiwix-serve"), "#!/bin/sh\necho kiwix-serve fake 3.10.0\n", 0o755);
  write(path.join(stage, folder, "kiwix-manage"), "#!/bin/sh\necho kiwix-manage fake\n", 0o755);
  spawnSync("tar", ["-czf", path.join(stage, "archive.tar.gz"), "-C", stage, folder]);
  const archive = fs.readFileSync(path.join(stage, "archive.tar.gz"));
  write(path.join(stage, "empty", "readme.txt"), "nothing here\n");
  spawnSync("tar", ["-czf", path.join(stage, "empty.tar.gz"), "-C", stage, "empty"]);
  const empty = fs.readFileSync(path.join(stage, "empty.tar.gz"));
  fs.rmSync(stage, { recursive: true, force: true });

  const names = [
    "kiwix-tools_linux-x86_64-3.7.0.tar.gz", "kiwix-tools_linux-x86_64-3.10.0.tar.gz", "kiwix-tools_linux-x86_64-3.9.1.tar.gz",
    "kiwix-tools_linux-aarch64-3.10.0.tar.gz", "kiwix-tools_linux-armv6-3.10.0.tar.gz",
    "kiwix-tools_macos-arm64-3.10.0.tar.gz", "kiwix-tools_macos-x86_64-3.10.0.tar.gz",
    "kiwix-tools_win-i686-3.10.0.zip",
  ];
  const listing = `<html><body><h1>Index of /release/kiwix-tools/</h1><pre><a href="../">../</a>\n${names.map((name) => `<a href="${name}">${name}</a>  01-Oct-2026 10:00  12345678`).join("\n")}\n</pre></body></html>`;
  const remote = { requests: [], serveEmpty: false, server: null, url: "", listing };
  remote.server = http.createServer((req, res) => {
    remote.requests.push(req.url);
    if (req.url === "/release/kiwix-tools/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(listing); }
    if (/^\/release\/kiwix-tools\/kiwix-tools_.*\.tar\.gz$/.test(req.url)) { res.writeHead(200, { "content-type": "application/gzip" }); return res.end(remote.serveEmpty ? empty : archive); }
    res.writeHead(404); res.end("not found");
  });
  remote.start = () => new Promise((resolve) => remote.server.listen(0, "127.0.0.1", () => { remote.url = `http://127.0.0.1:${remote.server.address().port}/release/kiwix-tools/`; resolve(); }));
  remote.close = () => new Promise((resolve) => { remote.server.closeAllConnections(); remote.server.close(resolve); });
  return remote;
}

/**
 * The chat puts the date and time behind the question (src/calculate.js, nowNote). A stand-in model answers the
 * question as the user wrote it: this takes the line off and keeps it as `request.dateNote`, for the tests that ask.
 */
export function takeDateNote(request) {
  for (const message of request.messages || []) {
    if (message.role !== "user" || typeof message.content !== "string") continue;
    const at = message.content.lastIndexOf("\n\n(Note from Arviro, not the user: it is now ");
    if (at < 0) continue;
    request.dateNote = message.content.slice(at + 2);
    message.content = message.content.slice(0, at);
  }
  return request;
}
