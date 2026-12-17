import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, normalizeConfig } from "../src/config.js";
import { keepAwake } from "../src/awake.js";
import { createLibrary, formatAge, formatBytes, formatSizes, formatLibraryRows, formatUpdate, formatVerify, parseCatalog, parseChecksumFile, parseMeta4, xmlElements, zimEdition } from "../src/library.js";
import { fixtureConfig, makeFixture, startFakeDownloads, WIKIPEDIA_BOOK, WIKIVOYAGE_BOOK } from "./helpers.js";

const fixture = makeFixture();
const cli = fileURLToPath(new URL("../bin/arviro.js", import.meta.url));
const remote = startFakeDownloads();
const { NEW_WIKIPEDIA, ZIM_BYTES, catalogFeed, meta4 } = remote;
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const md5 = (buffer) => crypto.createHash("md5").update(buffer).digest("hex");

before(() => remote.start());
after(async () => {
  await remote.close();
  fixture.cleanup();
});

// No test asks the system to stay awake, except the one that checks when it is asked.
const quiet = { log: () => {}, retryDelayMs: 10, keepAwake: () => () => {} };
const rawLibrary = () => ({
  downloads: [
    { zim: "wikipedia_nl_all_nopic" },
    { map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf` },
  ],
  kiwixCatalog: `${remote.url}/catalog/v2`,
});
const makeConfig = (library = rawLibrary()) => fixtureConfig(fixture, { library });
const clock = (iso) => () => new Date(iso);

test("xmlElements, parseCatalog, parseMeta4 and parseChecksumFile read the download formats", () => {
  const elements = xmlElements('<a><b x="1 &amp; 2">one</b><bc>no</bc><b/><b y="z">two</b></a>', "b");
  assert.deepEqual(elements.map((element) => element.body), ["one", "", "two"]);
  assert.equal(elements[0].attributes.x, "1 & 2");

  const latest = parseCatalog(catalogFeed("https://download.example"), "wikipedia_nl_all_nopic", "https://library.example/catalog/v2/entries");
  assert.equal(latest.file, `${NEW_WIKIPEDIA}.zim`);
  assert.equal(latest.url, `https://download.example/zim/wikipedia/${NEW_WIKIPEDIA}.zim`);
  assert.equal(latest.meta4Url, `${latest.url}.meta4`);
  assert.equal(latest.bytes, ZIM_BYTES.length);
  assert.equal(latest.updated, "2026-09-15T00:00:00Z");
  assert.equal(parseCatalog('<feed xmlns="http://www.w3.org/2005/Atom"></feed>', "wikipedia_nl_all_nopic"), null);
  // The file name decides where the download goes: a catalogue must not be able to point outside the ZIM folder or at another series.
  const traversal = catalogFeed("https://download.example").replace(`/zim/wikipedia/${NEW_WIKIPEDIA}.zim.meta4`, "/zim/..%2F..%2Fwikipedia_nl_all_nopic_2026-09.zim.meta4");
  assert.equal(parseCatalog(traversal, "wikipedia_nl_all_nopic"), null);
  const otherSeries = catalogFeed("https://download.example").replace(`${NEW_WIKIPEDIA}.zim.meta4`, "wikipedia_de_all_maxi_2026-09.zim.meta4");
  assert.equal(parseCatalog(otherSeries, "wikipedia_nl_all_nopic"), null);
  // The feed lists the book under the name without its flavour; the file name of the right flavour decides.
  assert.equal(parseCatalog(catalogFeed("https://download.example"), "wikipedia_nl_all_maxi").file, "wikipedia_nl_all_maxi_2026-09.zim");
  assert.equal(parseCatalog(catalogFeed("https://download.example"), "wikipedia_nl_all"), null);

  const link = parseMeta4(meta4("https://download.example"));
  assert.equal(link.size, ZIM_BYTES.length);
  assert.deepEqual(link.hashes[0], { algorithm: "sha256", hex: sha256(ZIM_BYTES) });
  assert.deepEqual(link.urls, [`https://download.example/mirror/${NEW_WIKIPEDIA}.zim`, `https://download.example/zim/wikipedia/${NEW_WIKIPEDIA}.zim`]);

  const hex = md5(Buffer.from("x"));
  assert.deepEqual(parseChecksumFile(`${hex}  file.pbf\n`, "file.pbf"), { algorithm: "md5", hex });
  assert.deepEqual(parseChecksumFile(`${sha256(Buffer.from("other"))}  other.pbf\nMD5 (file.pbf) = ${hex.toUpperCase()}\n`, "file.pbf"), { algorithm: "md5", hex });
  assert.equal(parseChecksumFile("nothing here", "file.pbf"), null);
  assert.equal(zimEdition("wikipedia_nl_all_nopic_2026-04.zim"), "2026-04");
  assert.equal(zimEdition("wikipedia_nl_all_nopic"), null);
});

test("formatting helpers", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(3.3 * 1024 ** 3), "3.3 GB");
  assert.equal(formatBytes(null), "?");
  assert.equal(formatSizes(1024 ** 2, 3 * 1024 ** 2), "1.0 MB of 3.0 MB");
  assert.equal(formatSizes(1_675_057, 1_642_808), "1675057 of 1642808 bytes", "the same rounded size says nothing");
  assert.equal(formatAge(0.5), "today");
  assert.equal(formatAge(12.7), "12 days old");
  assert.equal(formatAge(200), "6 months old");
  assert.equal(formatAge(900), "2 years old");
});

test("the download list is validated", () => {
  const config = makeConfig();
  assert.deepEqual(config.library.downloads.map((item) => [item.id, item.kind]), [["wikipedia_nl_all_nopic", "zim"], ["test", "map"]]);
  assert.equal(config.library.downloads[1].checksum, `${remote.url}/europe/testland-latest.osm.pbf.md5`);
  assert.equal(config.library.downloads[1].file, path.join(fixture.root, "maps/test.osm.pbf"));
  assert.equal(config.library.stateFile, path.join(fixture.root, "data", "library.json"));
  assert.equal(config.library.indexAfterUpdate, true);
  assert.equal(config.library.keepOldEditions, false);
  assert.equal(normalizeConfig({}).library.kiwixCatalog, "https://library.kiwix.org/catalog/v2");

  const custom = makeConfig({ downloads: [{ map: "test", url: "https://example.org/x.pbf", checksum: "x.pbf.sha256" }, { zim: "wikivoyage_nl_all_maxi", checksum: false }] });
  assert.equal(custom.library.downloads[0].checksum, "https://example.org/x.pbf.sha256");
  assert.equal(custom.library.downloads[1].checksum, false);
  assert.equal(makeConfig({ downloads: [{ map: "test", url: "https://example.org/x.pbf", checksum: false }] }).library.downloads[0].checksum, null);

  const rejects = (library, pattern) => assert.throws(() => makeConfig(library), pattern);
  rejects({ downloads: {} }, /must be a list/);
  rejects({ downloads: [{}] }, /needs "zim"/);
  rejects({ downloads: [{ zim: "x", map: "test" }] }, /not several/);
  // File entries: a path inside a document source, a URL, and optionally a checksum, a note and a numbered range.
  const docsUrl = `${remote.url}/docs/guide.pdf`;
  rejects({ downloads: [{ file: "web/guide.pdf", url: docsUrl }] }, /say in "source"/);
  rejects({ downloads: [{ file: "web/guide.pdf", url: docsUrl, source: "maps" }] }, /not a document source/);
  rejects({ downloads: [{ file: "web/guide.pdf", source: "library" }] }, /needs the "url"/);
  rejects({ downloads: [{ file: "../guide.pdf", url: docsUrl, source: "library" }] }, /must not contain/);
  rejects({ downloads: [{ file: "/etc/guide.pdf", url: docsUrl, source: "library" }] }, /relative to the source folder/);
  rejects({ downloads: [{ file: "web/.hidden/guide.pdf", url: docsUrl, source: "library" }] }, /hidden/);
  rejects({ downloads: [{ file: "web/part-{n}.pdf", url: docsUrl, source: "library" }] }, /needs a "range"/);
  rejects({ downloads: [{ file: "web/part.pdf", url: docsUrl, source: "library", range: [1, 3] }] }, /need "\{n\}"/);
  rejects({ downloads: [{ file: "web/part-{n}.pdf", url: `${remote.url}/docs/part-{n}.pdf`, source: "library", range: [3, 1] }] }, /smaller than the first/);
  rejects({ downloads: [{ file: "web/part-{n}.pdf", url: `${remote.url}/docs/part-{n}.pdf`, source: "library", range: [1, 9000] }] }, /more than 500 files/);
  rejects({ downloads: [{ file: "web/guide.pdf", url: docsUrl, source: "library" }, { file: "web/guide.pdf", url: docsUrl, source: "library" }] }, /listed twice/);
  rejects({ downloads: [{ file: "web/guide.pdf", url: docsUrl, source: "library", refreshDays: 0 }] }, /refreshDays must be a whole number of days/);
  rejects({ downloads: [{ file: "web/guide.pdf", url: docsUrl, source: "library", refreshDays: "soon" }] }, /refreshDays/);
  assert.equal(makeConfig({ downloads: [{ file: "web/guide.pdf", url: docsUrl, source: "library", refreshDays: 30 }] }).library.downloads[0].refreshDays, 30);
  const files = makeConfig({ downloads: [
    { file: "web/guide.pdf", url: docsUrl, source: "library", checksum: "guide.pdf.sha256", note: "Example Org, CC BY 4.0" },
    { file: "web/part-{n}.pdf", url: `${remote.url}/docs/part-{n}.pdf`, source: "library", range: [1, 3], pad: 2 },
    { file: "web/pinned.pdf", url: `${remote.url}/docs/pinned.pdf`, source: "library", checksum: `sha256:${"ab".repeat(32)}` },
  ] }).library.downloads;
  assert.deepEqual(files.map((item) => item.id), ["library/web/guide.pdf", "library/web/part-01.pdf", "library/web/part-02.pdf", "library/web/part-03.pdf", "library/web/pinned.pdf"]);
  assert.equal(files[0].file, path.join(fixture.library, "web", "guide.pdf"));
  assert.equal(files[0].checksum, `${remote.url}/docs/guide.pdf.sha256`);
  assert.equal(files[0].note, "Example Org, CC BY 4.0");
  assert.equal(files[2].url, `${remote.url}/docs/part-02.pdf`);
  assert.deepEqual(files[4].checksumHex, { algorithm: "sha256", hex: "ab".repeat(32) });
  // With one document source, "source" can be left out; the range's numbers are as wide as the last one.
  const single = normalizeConfig({ sources: { docs: { path: fixture.library } }, library: { downloads: [{ file: "a/{n}.pdf", url: "https://example.org/{n}.pdf", range: [8, 12] }] } });
  assert.deepEqual(single.library.downloads.map((item) => item.relative), ["a/08.pdf", "a/09.pdf", "a/10.pdf", "a/11.pdf", "a/12.pdf"]);
  rejects({ downloads: [{ zim: "wikipedia_nl_all_nopic_2026-04" }] }, /without the edition date/);
  rejects({ downloads: [{ zim: "bad name" }] }, /not a ZIM name/);
  rejects({ downloads: [{ map: "nowhere", url: "https://example.org/x" }] }, /not a region/);
  rejects({ downloads: [{ map: "test" }] }, /needs the "url"/);
  rejects({ downloads: [{ map: "test", url: "ftp://example.org/x" }] }, /http or https/);
  rejects({ downloads: [{ zim: "a" }, { zim: "a" }] }, /listed twice/);
  assert.throws(() => normalizeConfig({ library: { downloads: [{ zim: "wikipedia_nl_all_nopic" }] } }), ConfigError);
});

test("status lists the files in the library, their age, and files outside the download list", () => {
  const rows = createLibrary(makeConfig(), { ...quiet, now: clock("2026-10-03T12:00:00Z") }).status();
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(byId.wikipedia_nl_all_nopic.file, `${WIKIPEDIA_BOOK}.zim`);
  assert.equal(byId.wikipedia_nl_all_nopic.edition, "2026-04");
  assert.equal(Math.floor(byId.wikipedia_nl_all_nopic.ageDays), 185);
  assert.equal(byId.wikipedia_nl_all_nopic.managed, true);
  assert.equal(byId.wikipedia_nl_all_nopic.verifiedAt, null);
  assert.equal(byId.test.kind, "map");
  assert.equal(byId.test.exists, true);
  assert.equal(byId.wikivoyage_nl_all_maxi.managed, false);
  assert.equal(byId.wikivoyage_nl_all_maxi.file, `${WIKIVOYAGE_BOOK}.zim`);
  const text = formatLibraryRows(rows);
  assert.match(text, /wikipedia_nl_all_nopic +zim +wikipedia_nl_all_nopic_2026-04\.zim +0 B +edition 2026-04 +6 months old +checksum unknown/);
  assert.match(text, /wikivoyage_nl_all_maxi .* not in library\.downloads/);
  assert.equal(formatLibraryRows([]), "The library is empty: no ZIM files, map regions or library.downloads are configured.");
});

test("check reports newer editions without downloading anything", async () => {
  // The placeholder map was never downloaded by arviro, so its own date is compared with the server's.
  const old = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(path.join(fixture.root, "maps/test.osm.pbf"), old, old);
  remote.requests.length = 0;
  const rows = await createLibrary(makeConfig(), quiet).check();
  const [wikipedia, map] = rows;
  assert.equal(wikipedia.verdict, "newer");
  assert.equal(wikipedia.remote.file, `${NEW_WIKIPEDIA}.zim`);
  assert.equal(map.verdict, "newer");
  assert.equal(map.remote.modifiedAt, "2026-04-01T06:00:00.000Z");
  assert.ok(!remote.requests.some((line) => /^GET \/(zim|mirror)\/.*\.zim$/.test(line) || line === "GET /europe/testland-latest.osm.pbf"), remote.requests.join("\n"));
  assert.ok(remote.requests.includes("HEAD /europe/testland-latest.osm.pbf"));
  assert.match(formatLibraryRows(rows), /NEWER: wikipedia_nl_all_nopic_2026-09\.zim \(293 kB\)/);

  // The catalogue was asked by the full name first and then by the name without the flavour.
  assert.ok(remote.requests.includes("GET /catalog/v2/entries?name=wikipedia_nl_all_nopic&count=50"), remote.requests.join("\n"));
  assert.ok(remote.requests.includes("GET /catalog/v2/entries?name=wikipedia_nl_all&count=50"), remote.requests.join("\n"));
  const unknownName = await createLibrary(makeConfig({ downloads: [{ zim: "nothing_here" }], kiwixCatalog: `${remote.url}/catalog/v2` }), quiet).check();
  assert.equal(unknownName[0].verdict, "error");
  assert.match(unknownName[0].error, /not in the Kiwix catalogue/);
  await assert.rejects(createLibrary(makeConfig(), quiet).check(["typo"]), /not in library\.downloads/);
});

test("update downloads new editions, verifies checksums, removes old editions and records the state", async () => {
  const config = makeConfig();
  const library = createLibrary(config, { ...quiet, now: clock("2026-10-03T12:00:00Z") });
  const summary = await library.update();
  assert.equal(summary.downloaded, 2);
  assert.equal(summary.failed, 0);
  const [wikipedia, map] = summary.items;
  assert.equal(wikipedia.action, "downloaded");
  assert.equal(wikipedia.file, `${NEW_WIKIPEDIA}.zim`);
  assert.deepEqual(wikipedia.removed, [`${WIKIPEDIA_BOOK}.zim`, "wikipedia_nl_all_nopic_2025-01.zim"]);
  assert.ok(ZIM_BYTES.equals(fs.readFileSync(path.join(fixture.zimDir, `${NEW_WIKIPEDIA}.zim`))));
  assert.ok(!fs.existsSync(path.join(fixture.zimDir, `${WIKIPEDIA_BOOK}.zim`)));
  assert.ok(fs.existsSync(path.join(fixture.zimDir, `${WIKIVOYAGE_BOOK}.zim`)), "other series are left alone");
  assert.ok(!fs.existsSync(path.join(fixture.zimDir, `${NEW_WIKIPEDIA}.zim.part`)));
  assert.equal(map.action, "downloaded");
  assert.equal(fs.readFileSync(path.join(fixture.root, "maps/test.osm.pbf"), "utf8"), "map extract, version one");
  // Permissions: a replaced file keeps its mode, a new edition follows the edition before it, a first download is 0600.
  assert.equal(fs.statSync(path.join(fixture.root, "maps/test.osm.pbf")).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.join(fixture.zimDir, `${NEW_WIKIPEDIA}.zim`)).mode & 0o777, 0o644);

  const state = JSON.parse(fs.readFileSync(config.library.stateFile, "utf8"));
  assert.equal(state.items["zim:wikipedia_nl_all_nopic"].checksum, `sha256:${sha256(ZIM_BYTES)}`);
  assert.equal(state.items["zim:wikipedia_nl_all_nopic"].downloadedAt, "2026-10-03T12:00:00.000Z");
  assert.equal(state.items["map:test"].checksum, `md5:${md5(remote.map.bytes)}`);
  assert.equal(state.items["map:test"].remoteModified, "2026-04-01T06:00:00.000Z");
  assert.match(formatUpdate(summary), /wikipedia_nl_all_nopic +downloaded wikipedia_nl_all_nopic_2026-09\.zim \(293 kB\); removed wikipedia_nl_all_nopic_2026-04\.zim, wikipedia_nl_all_nopic_2025-01\.zim/);
  assert.match(formatUpdate(summary), /2 downloaded, 0 failed\./);

  // Everything is current now; the status shows the checksums as verified.
  const again = await library.update();
  assert.deepEqual(again.items.map((row) => row.action), ["current", "current"]);
  const rows = library.status();
  assert.equal(rows[0].edition, "2026-09");
  assert.equal(rows[0].verifiedAt, "2026-10-03T12:00:00.000Z");
  assert.equal(rows[1].edition, "2026-04-01");

  // A new map build on the server is noticed by its checksum, and replaces the file, keeping its permissions.
  remote.map = { bytes: Buffer.from("map extract, version two"), modified: "Thu, 01 Oct 2026 06:00:00 GMT" };
  fs.chmodSync(path.join(fixture.root, "maps/test.osm.pbf"), 0o600);
  assert.equal((await library.check(["test"]))[0].verdict, "newer");
  const third = await library.update(["test"]);
  assert.equal(third.items[0].action, "downloaded");
  assert.equal(fs.readFileSync(path.join(fixture.root, "maps/test.osm.pbf"), "utf8"), "map extract, version two");
  assert.equal(fs.statSync(path.join(fixture.root, "maps/test.osm.pbf")).mode & 0o777, 0o600);
  assert.equal(library.status()[1].edition, "2026-10-01");
});

test("file downloads keep documents from the web inside a document source and up to date", async () => {
  const sha256Of = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
  const library = createLibrary(makeConfig({ downloads: [
    { file: "web/guide.pdf", url: `${remote.url}/docs/guide.pdf`, source: "library", checksum: "guide.pdf.sha256", note: "Example Org, CC BY 4.0" },
    { file: "web/part-{n}.pdf", url: `${remote.url}/docs/part-{n}.pdf`, source: "library", range: [1, 3], pad: 2 },
    { file: "web/pinned.pdf", url: `${remote.url}/docs/pinned.pdf`, source: "library", checksum: `sha256:${sha256Of(remote.docs["/docs/pinned.pdf"].bytes)}` },
  ] }), { ...quiet, now: clock("2026-10-17T12:00:00Z") });

  const before = library.status();
  assert.deepEqual(before.map((row) => [row.id, row.kind, row.exists]), [
    ["library/web/guide.pdf", "file", false], ["library/web/part-01.pdf", "file", false], ["library/web/part-02.pdf", "file", false], ["library/web/part-03.pdf", "file", false], ["library/web/pinned.pdf", "file", false],
    ["wikipedia_nl_all_nopic", "zim", true], ["wikivoyage_nl_all_maxi", "zim", true], ["test", "map", true],
  ]);
  assert.equal(before[0].note, "Example Org, CC BY 4.0");
  assert.match(formatLibraryRows(before), /library\/web\/guide\.pdf +file +not downloaded +\(Example Org, CC BY 4\.0\)/);
  assert.deepEqual((await library.check()).map((row) => row.verdict), ["missing", "missing", "missing", "missing", "missing"]);

  const summary = await library.update();
  assert.equal(summary.downloaded, 5, formatUpdate(summary));
  const guide = path.join(fixture.library, "web", "guide.pdf");
  assert.equal(fs.readFileSync(guide, "utf8"), "%PDF-1.4 guide, first edition");
  assert.equal(fs.readFileSync(path.join(fixture.library, "web", "part-03.pdf"), "utf8"), "%PDF-1.4 part three");
  const state = JSON.parse(fs.readFileSync(makeConfig().library.stateFile, "utf8"));
  assert.equal(state.items["file:library/web/guide.pdf"].checksum, `sha256:${sha256Of(remote.docs["/docs/guide.pdf"].bytes)}`);
  assert.equal(state.items["file:library/web/part-02.pdf"].remoteEtag, '"p2"');
  assert.equal(state.items["file:library/web/part-02.pdf"].checksum, `sha256:${sha256Of(remote.docs["/docs/part-02.pdf"].bytes)}`, "a file without a published checksum gets one recorded for verify");
  const after = library.status();
  assert.equal(after[0].edition, "2026-03-02");
  assert.equal(after[0].verifiedAt, "2026-10-17T12:00:00.000Z");
  assert.deepEqual((await library.check()).map((row) => row.verdict), ["current", "current", "current", "current", "current"]);
  assert.deepEqual((await library.verify()).map((row) => row.status), ["ok", "ok", "ok", "ok", "ok"]);

  // The website publishes a new guide (its checksum file changes), a new part two (its ETag changes), and a new
  // pinned document, which is not wanted: the pinned checksum keeps the edition that is there.
  remote.docs["/docs/guide.pdf"] = { bytes: Buffer.from("%PDF-1.4 guide, second edition"), modified: "Thu, 01 Oct 2026 10:00:00 GMT", etag: '"guide-2"' };
  remote.docs["/docs/part-02.pdf"] = { bytes: Buffer.from("%PDF-1.4 part two, revised"), etag: '"p2b"' };
  remote.docs["/docs/pinned.pdf"] = { bytes: Buffer.from("%PDF-1.4 pinned, newer"), modified: "Thu, 01 Oct 2026 10:00:00 GMT", etag: '"pinned-2"' };
  assert.deepEqual((await library.check()).map((row) => row.verdict), ["newer", "current", "newer", "current", "current"]);
  const again = await library.update();
  assert.deepEqual(again.items.map((row) => row.action), ["downloaded", "current", "downloaded", "current", "current"]);
  assert.equal(fs.readFileSync(guide, "utf8"), "%PDF-1.4 guide, second edition");
  assert.equal(fs.readFileSync(path.join(fixture.library, "web", "part-02.pdf"), "utf8"), "%PDF-1.4 part two, revised");
  assert.equal(fs.readFileSync(path.join(fixture.library, "web", "pinned.pdf"), "utf8"), "%PDF-1.4 pinned edition");
  assert.equal(library.status()[0].edition, "2026-10-01");

  // The server that breaks on HEAD was checked through a GET of the first byte.
  assert.ok(remote.requests.includes("HEAD /docs/pinned.pdf") && remote.requests.includes("GET /docs/pinned.pdf"), remote.requests.join("\n"));

  // A damaged or replaced copy is noticed by verify, by check, and repaired by a plain update.
  const partOne = path.join(fixture.library, "web", "part-01.pdf");
  fs.appendFileSync(partOne, "!");
  assert.deepEqual((await library.verify(["library/web/part-01.pdf"])).map((row) => row.status), ["mismatch"]);
  assert.equal(library.status()[1].verifiedAt, null, "a failed verification is not shown as verified");
  const damaged = await library.check(["library/web/part-01.pdf"]);
  assert.equal(damaged[0].verdict, "damaged");
  assert.match(formatLibraryRows(damaged), /DAMAGED: the file differs/);
  fs.appendFileSync(path.join(fixture.library, "web", "pinned.pdf"), "!");
  assert.equal((await library.check(["library/web/pinned.pdf"]))[0].verdict, "damaged", "a pinned file that lost its hash is fetched again");
  // The server offers the newer, unwanted edition: the download does not match the pin and is discarded.
  assert.equal((await library.update(["library/web/pinned.pdf"])).items[0].action, "failed");
  remote.docs["/docs/pinned.pdf"] = { bytes: Buffer.from("%PDF-1.4 pinned edition"), modified: "Mon, 02 Mar 2026 10:00:00 GMT", etag: '"pinned-1"', headFails: true };
  const repaired = await library.update(["library/web/part-01.pdf", "library/web/pinned.pdf"]);
  assert.deepEqual(repaired.items.map((row) => row.action), ["downloaded", "downloaded"]);
  assert.equal(fs.readFileSync(partOne, "utf8"), "%PDF-1.4 part one");
  assert.deepEqual((await library.verify(["library/web/part-01.pdf"])).map((row) => row.status), ["ok"]);

  // Before its first download a pinned file says so, instead of "checksum unknown".
  const fresh = createLibrary(makeConfig({ downloads: [{ file: "web/other.pdf", url: `${remote.url}/docs/guide.pdf`, source: "library", checksum: `sha256:${"cd".repeat(32)}` }] }), quiet);
  fs.writeFileSync(path.join(fixture.library, "web", "other.pdf"), "by hand");
  assert.match(formatLibraryRows(fresh.status()), /other\.pdf +file +other\.pdf .* checksum pinned, not yet verified/);
  fs.rmSync(path.join(fixture.library, "web"), { recursive: true, force: true });
});

test("a page that differs with every request is downloaded whole, without resuming and without a size from an earlier request", async () => {
  const web = path.join(fixture.library, "web");
  const library = createLibrary(makeConfig({ downloads: [
    { file: "web/dynamic.html", url: `${remote.url}/docs/dynamic.html`, source: "library" },
    { file: "web/zipped.html", url: `${remote.url}/docs/zipped.html`, source: "library" },
    { file: "web/broken.pdf", url: `${remote.url}/docs/broken.pdf`, source: "library" },
  ] }), quiet);
  // What an interrupted run of an earlier version left behind must not be glued to the new download.
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, "dynamic.html.part"), "STALE HALF OF ANOTHER RENDER");
  const summary = await library.update();
  assert.deepEqual(summary.items.map((row) => row.action), ["downloaded", "downloaded", "failed"], formatUpdate(summary));
  const page = fs.readFileSync(path.join(web, "dynamic.html"), "utf8");
  assert.match(page, /^<html><body><p>Reset the router with the button\.<\/p><\/body><\/html><!-- render x+ -->$/);
  assert.equal(fs.readFileSync(path.join(web, "zipped.html"), "utf8").length, remote.docs["/docs/zipped.html"].bytes.length, "the page arrives unzipped and whole");
  assert.match(summary.items[2].error, /terminated|closed|aborted|socket/i);
  assert.deepEqual(fs.readdirSync(web).sort(), ["dynamic.html", "zipped.html"], "no .part file is left, also not of the download that failed");
  // The checksum of what arrived is recorded, so verify works; --force fetches the next render.
  assert.deepEqual((await library.verify(["library/web/dynamic.html", "library/web/zipped.html"])).map((row) => row.status), ["ok", "ok"]);
  const again = await library.update(["library/web/dynamic.html"], { force: true });
  assert.equal(again.items[0].action, "downloaded");
  assert.notEqual(fs.readFileSync(path.join(web, "dynamic.html"), "utf8"), page);
  assert.deepEqual((await library.verify(["library/web/dynamic.html"])).map((row) => row.status), ["ok"]);

  // The server says nothing about versions of this page (no ETag, no Last-Modified, HEAD refused): the check cannot
  // tell, unless the entry says after how many days to fetch it again.
  assert.equal((await library.check(["library/web/dynamic.html"]))[0].verdict, "unknown");
  assert.match(formatLibraryRows(await library.check(["library/web/dynamic.html"])), /cannot tell whether a newer version exists; use --force, or set refreshDays/);
  const refreshing = (date) => createLibrary(makeConfig({ downloads: [{ file: "web/dynamic.html", url: `${remote.url}/docs/dynamic.html`, source: "library", refreshDays: 30 }] }), { ...quiet, now: clock(date) });
  const first = await refreshing("2026-11-18T12:00:00Z").update([], { force: true });
  assert.equal(first.items[0].action, "downloaded");
  const fetched = fs.readFileSync(path.join(web, "dynamic.html"), "utf8");
  assert.equal((await refreshing("2026-12-10T12:00:00Z").check())[0].verdict, "current");
  assert.deepEqual((await refreshing("2026-12-10T12:00:00Z").update()).items.map((row) => row.action), ["current"]);
  const due = await refreshing("2026-12-19T12:00:00Z").check();
  assert.equal(due[0].verdict, "due");
  assert.match(formatLibraryRows(due), /DUE: older than its refreshDays/);
  assert.deepEqual((await refreshing("2026-12-19T12:00:00Z").update()).items.map((row) => row.action), ["downloaded"]);
  assert.notEqual(fs.readFileSync(path.join(web, "dynamic.html"), "utf8"), fetched);
  assert.equal((await refreshing("2026-12-20T12:00:00Z").check())[0].verdict, "current", "the count starts again at the download");
  // A server that does tell versions is believed: refreshDays does not make an unchanged file due.
  const telling = createLibrary(makeConfig({ downloads: [{ file: "web/zipped.html", url: `${remote.url}/docs/zipped.html`, source: "library", refreshDays: 1 }] }), { ...quiet, now: clock("2027-06-01T12:00:00Z") });
  assert.equal((await telling.check())[0].verdict, "current");
  fs.rmSync(web, { recursive: true, force: true });
});

test("verify recomputes checksums and notices a changed file", async () => {
  const library = createLibrary(makeConfig(), quiet);
  assert.deepEqual((await library.verify()).map((row) => row.status), ["ok", "ok"]);
  fs.appendFileSync(path.join(fixture.root, "maps/test.osm.pbf"), "!");
  const rows = await library.verify();
  assert.deepEqual(rows.map((row) => row.status), ["ok", "mismatch"]);
  assert.match(formatVerify(rows), /test +MISMATCH +test\.osm\.pbf differs .*arviro library update --force test/);
  const repaired = await library.update(["test"], { force: true });
  assert.equal(repaired.items[0].action, "downloaded");
  assert.deepEqual((await library.verify(["test"])).map((row) => row.status), ["ok"]);
  const unmanaged = createLibrary(makeConfig({ downloads: [{ zim: "wikivoyage_nl_all_maxi" }], kiwixCatalog: `${remote.url}/catalog/v2` }), quiet);
  assert.equal((await unmanaged.verify())[0].status, "unknown");
});

test("a download continues from a .part file and falls back to a mirror", async () => {
  const config = makeConfig({ downloads: [{ zim: "wikipedia_nl_all_nopic" }], kiwixCatalog: `${remote.url}/catalog/v2`, keepOldEditions: true });
  const target = path.join(fixture.zimDir, `${NEW_WIKIPEDIA}.zim`);
  fs.rmSync(target, { force: true });
  fs.writeFileSync(`${target}.part`, ZIM_BYTES.subarray(0, 100_000));
  remote.requests.length = 0;
  remote.canonicalFails = true;
  try {
    const summary = await createLibrary(config, quiet).update();
    assert.equal(summary.items[0].action, "downloaded");
  } finally {
    remote.canonicalFails = false;
  }
  assert.ok(ZIM_BYTES.equals(fs.readFileSync(target)));
  assert.ok(remote.requests.some((line) => line === `GET /mirror/${NEW_WIKIPEDIA}.zim range=bytes=100000-`), remote.requests.join("\n"));
  assert.ok(fs.existsSync(path.join(fixture.zimDir, `${WIKIVOYAGE_BOOK}.zim`)));

  // A server that ignores the Range header answers 200 with the whole file; the partial file is then overwritten.
  fs.rmSync(target, { force: true });
  fs.writeFileSync(`${target}.part`, Buffer.from("stale bytes"));
  remote.ignoreRange = true;
  try {
    const summary = await createLibrary(config, quiet).update();
    assert.equal(summary.items[0].action, "downloaded");
  } finally {
    remote.ignoreRange = false;
  }
  assert.ok(ZIM_BYTES.equals(fs.readFileSync(target)));
}, { timeout: 60_000 });

test("a download whose checksum does not match is discarded", async () => {
  const config = makeConfig({ downloads: [{ map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf`, checksum: `${remote.url}/zim/wikipedia/${NEW_WIKIPEDIA}.zim.meta4` }] });
  const before = fs.readFileSync(path.join(fixture.root, "maps/test.osm.pbf"));
  const summary = await createLibrary(config, quiet).update([], { force: true });
  assert.equal(summary.items[0].action, "failed");
  assert.match(summary.items[0].error, /checksum of the download does not match/);
  assert.ok(before.equals(fs.readFileSync(path.join(fixture.root, "maps/test.osm.pbf"))), "the old file is kept");
  assert.ok(!fs.existsSync(path.join(fixture.root, "maps/test.osm.pbf.part")));
}, { timeout: 60_000 });

test("a download that would leave too little free space is not started", async () => {
  const downloads = [{ map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf` }];
  const target = path.join(fixture.root, "maps/test.osm.pbf");
  const before = fs.readFileSync(target);
  const asked = [];
  const disk = (free) => ({ ...quiet, freeBytes: (directory) => { asked.push(directory); return free; } });
  // 6 GB free and 5 GB to stay free: a download of a few bytes fits, on the disk of the file it writes.
  const fits = await createLibrary(makeConfig({ downloads }), disk(6 * 1024 ** 3)).update([], { force: true });
  assert.equal(fits.items[0].action, "downloaded");
  assert.equal(asked[0], path.dirname(target));
  // 4 GB free: nothing is fetched, the old file stays, and the message names the setting.
  fs.writeFileSync(target, before);
  const full = await createLibrary(makeConfig({ downloads }), disk(4 * 1024 ** 3)).update([], { force: true });
  assert.equal(full.items[0].action, "failed");
  assert.match(full.items[0].error, /not enough free space: .*4\.0 GB is free, and 5\.0 GB must stay free \(library\.minFreeGb\)/);
  assert.equal(full.items[0].secondTry, undefined, "the disk is the same a moment later: no second round");
  assert.equal(asked.length, 2, "asked once for the download that fitted and once for this one");
  assert.ok(before.equals(fs.readFileSync(target)));
  assert.ok(!fs.existsSync(`${target}.part`));
  // A smaller reserve lets it through; 0 does not look at the disk at all; a system that does not say is not an obstacle.
  const smaller = await createLibrary(makeConfig({ downloads, minFreeGb: 1 }), disk(4 * 1024 ** 3)).update([], { force: true });
  assert.equal(smaller.items[0].action, "downloaded");
  asked.length = 0;
  const off = await createLibrary(makeConfig({ downloads, minFreeGb: 0 }), disk(0)).update([], { force: true });
  assert.equal(off.items[0].action, "downloaded");
  assert.equal(asked.length, 0);
  const unknown = await createLibrary(makeConfig({ downloads }), disk(null)).update([], { force: true });
  assert.equal(unknown.items[0].action, "downloaded");
  assert.equal(makeConfig({ downloads }).library.minFreeGb, 5);
  assert.throws(() => makeConfig({ downloads, minFreeGb: -1 }), /library\.minFreeGb must be a number of gigabytes/);
  fs.writeFileSync(target, before);
}, { timeout: 60_000 });

test("what failed is tried once more at the end, unless trying again cannot change it", async () => {
  const downloads = [{ map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf` }];
  const target = path.join(fixture.root, "maps/test.osm.pbf");
  const before = fs.readFileSync(target);
  const logged = [];
  const options = { ...quiet, log: (line) => logged.push(line) };
  try {
    // The server is down for the check of the first round (a HEAD and the GET that replaces it) and back for the second.
    remote.mapFailures = 2;
    const summary = await createLibrary(makeConfig({ downloads }), options).update([], { force: true });
    assert.equal(summary.items[0].action, "downloaded");
    assert.equal(summary.items[0].secondTry, true);
    assert.equal(summary.items[0].again, undefined, "a note for the manager itself, not for the result");
    assert.deepEqual([summary.downloaded, summary.failed], [1, 0]);
    assert.ok(logged.includes("1 failed; trying it once more"), logged.join("\n"));
    assert.match(formatUpdate(summary), /downloaded test\.osm\.pbf \([^)]*\); at the second try/);
    // Down all the time: it fails twice, and the result says so.
    remote.mapFailures = 1000;
    const down = await createLibrary(makeConfig({ downloads }), options).update([], { force: true });
    assert.equal(down.items[0].action, "failed");
    assert.match(formatUpdate(down), /FAILED twice: .* answered 503/);
    remote.mapFailures = 0;
    // A wrong checksum is not a matter of trying again: the file would be fetched and discarded once more.
    logged.length = 0;
    const wrong = await createLibrary(makeConfig({ downloads: [{ ...downloads[0], checksum: `${remote.url}/zim/wikipedia/${NEW_WIKIPEDIA}.zim.meta4` }] }), options).update([], { force: true });
    assert.equal(wrong.items[0].action, "failed");
    assert.equal(wrong.items[0].secondTry, undefined);
    assert.ok(!logged.some((line) => line.includes("once more")));
  } finally {
    remote.mapFailures = 0;
    fs.writeFileSync(target, before);
  }
}, { timeout: 60_000 });

test("the system is asked to stay awake while something is downloaded, and only then", async () => {
  const downloads = [{ map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf` }];
  const target = path.join(fixture.root, "maps/test.osm.pbf");
  const before = fs.readFileSync(target);
  const calls = { asked: 0, released: 0 };
  const options = { ...quiet, keepAwake: () => { calls.asked += 1; return () => { calls.released += 1; }; } };
  try {
    const summary = await createLibrary(makeConfig({ downloads }), options).update([], { force: true });
    assert.equal(summary.items[0].action, "downloaded");
    assert.deepEqual(calls, { asked: 1, released: 1 });
    // Nothing to download: nothing is asked of the system.
    const current = await createLibrary(makeConfig({ downloads }), options).update();
    assert.equal(current.items[0].action, "current");
    assert.deepEqual(calls, { asked: 1, released: 1 });
    // A download that does not fit on the disk never starts, so nothing is asked of the system for it.
    const before2 = calls.asked;
    await createLibrary(makeConfig({ downloads }), { ...options, freeBytes: () => 0 }).update([], { force: true });
    assert.equal(calls.asked, before2);
    // Released also when the download fails, and never asked with library.keepAwake off.
    remote.mapFailures = 1000;
    await createLibrary(makeConfig({ downloads }), options).update([], { force: true });
    remote.mapFailures = 0;
    assert.equal(calls.asked, calls.released);
    const asked = calls.asked;
    await createLibrary(makeConfig({ downloads, keepAwake: false }), options).update([], { force: true });
    assert.equal(calls.asked, asked);
    assert.equal(makeConfig({ downloads }).library.keepAwake, true);
  } finally {
    remote.mapFailures = 0;
    fs.writeFileSync(target, before);
  }
  // The command is the system's own, tied to this process; where there is none, or it fails, nothing happens.
  const spawned = [];
  const child = { on: () => {}, unref: () => { child.unreffed = true; }, kill: () => { child.killed = true; } };
  const spawnImpl = (command, args, spawnOptions) => { spawned.push([command, args, spawnOptions]); return child; };
  const release = keepAwake({ platform: "darwin", pid: 4242, spawnImpl });
  assert.deepEqual(spawned[0], ["caffeinate", ["-i", "-w", "4242"], { stdio: "ignore" }]);
  assert.equal(child.unreffed, true);
  release();
  assert.equal(child.killed, true);
  keepAwake({ platform: "linux", pid: 4242, spawnImpl })();
  assert.deepEqual(spawned[1].slice(0, 2), ["systemd-inhibit", ["--what=idle:sleep", "--who=arviro", "--why=library download", "tail", "--pid=4242", "-f", "/dev/null"]]);
  keepAwake({ platform: "win32", pid: 4242, spawnImpl })();
  assert.equal(spawned.length, 2);
  assert.doesNotThrow(() => keepAwake({ platform: "darwin", spawnImpl: () => { throw new Error("spawn failed"); } })());
}, { timeout: 60_000 });

test("a ZIM without a published checksum is refused unless checksum is off", async () => {
  // The server stops serving the .meta4 file of the book, and there is no .sha256 file either.
  const config = makeConfig({ downloads: [{ zim: "wikipedia_nl_all_nopic" }], kiwixCatalog: `${remote.url}/catalog/v2`, keepOldEditions: true });
  remote.meta4Missing = true;
  try {
    fs.rmSync(path.join(fixture.zimDir, `${NEW_WIKIPEDIA}.zim`), { force: true });
    const refused = await createLibrary(config, quiet).update();
    assert.equal(refused.items[0].action, "failed");
    assert.match(refused.items[0].error, /no checksum is published/);
    const allowed = await createLibrary(makeConfig({ downloads: [{ zim: "wikipedia_nl_all_nopic", checksum: false }], kiwixCatalog: `${remote.url}/catalog/v2`, keepOldEditions: true }), quiet).update();
    assert.equal(allowed.items[0].action, "downloaded");
    assert.equal(JSON.parse(fs.readFileSync(config.library.stateFile, "utf8")).items["zim:wikipedia_nl_all_nopic"].checksum, null);
  } finally {
    remote.meta4Missing = false;
  }
});

test("the command line runs library status and update, and the index afterwards", async () => {
  const configPath = path.join(fixture.root, "library-config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    dataDir: path.join(fixture.root, "data"),
    sources: { library: { path: fixture.library } },
    kiwix: { zimDir: fixture.zimDir },
    maps: { regions: { test: path.join(fixture.root, "maps/test.osm.pbf") } },
    embedding: { provider: "none" },
    tools: { osmium: path.join(fixture.root, "bin/osmium"), pdftotext: false, kiwixServe: false },
    library: { downloads: [{ map: "test", url: `${remote.url}/europe/testland-latest.osm.pbf` }], kiwixCatalog: `${remote.url}/catalog/v2`, keepAwake: false },
  }));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args, "--config", configPath], { timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const status = await run("library", "status");
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^test +map +test\.osm\.pbf/m);
  assert.match(status.stdout, /wikivoyage_nl_all_maxi .*not in library\.downloads/);

  const update = await run("library", "update", "--force");
  assert.equal(update.code, 0, update.stderr);
  assert.match(update.stdout, /test +downloaded test\.osm\.pbf/);
  assert.match(update.stderr, /updating the search index/);
  assert.match(update.stdout, /"maps": \[\s*\{\s*"region": "test",\s*"indexed": true/);

  const skipped = await run("library", "update", "--force", "--no-index");
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.doesNotMatch(skipped.stderr, /updating the search index/);

  const unknown = await run("library", "dance");
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown library command/);
}, { timeout: 120_000 });

test("a file download whose file lies in a nested source is listed there, under either way of writing it", async () => {
  const root = path.join(fixture.root, "nested-downloads");
  const outer = path.join(root, "offline");
  const inner = path.join(outer, "devices");
  fs.mkdirSync(inner, { recursive: true });
  const configWith = (downloads) => normalizeConfig({
    dataDir: path.join(root, "data"),
    sources: { offline: { path: outer, description: "Offline" }, devices: { path: inner, description: "Device manuals", private: true } },
    embedding: { provider: "none" },
    library: { downloads },
  });
  const url = `${remote.url}/docs/guide.pdf`;
  const asOuter = configWith([{ file: "devices/web/guide.pdf", url, source: "offline" }, { file: "devices/parts/part-{n}.pdf", url: `${remote.url}/docs/part-{n}.pdf`, source: "offline", range: [1, 2], pad: 2 }]);
  const asInner = configWith([{ file: "web/guide.pdf", url, source: "devices" }]);
  const [guide, part1] = asOuter.library.downloads;
  assert.deepEqual([guide.id, guide.source, guide.relative, guide.file], ["devices/web/guide.pdf", "devices", "web/guide.pdf", path.join(inner, "web", "guide.pdf")]);
  assert.deepEqual(guide.written, { source: "offline", relative: "devices/web/guide.pdf", id: "offline/devices/web/guide.pdf", suggested: "web/guide.pdf" });
  assert.deepEqual(guide.aliases, ["offline/devices/web/guide.pdf"]);
  assert.equal(part1.id, "devices/parts/part-01.pdf");
  assert.equal(part1.written.suggested, "parts/part-{n}.pdf");
  assert.equal(asInner.library.downloads[0].id, guide.id);
  assert.equal(asInner.library.downloads[0].written, undefined);
  // The same file named both ways is one file listed twice.
  assert.throws(() => configWith([{ file: "devices/web/guide.pdf", url, source: "offline" }, { file: "web/guide.pdf", url, source: "devices" }]), /"devices\/web\/guide\.pdf" is listed twice/);

  // What was recorded under the name the entry used before carries over to the name it is listed under.
  const stateFile = asOuter.library.stateFile;
  fs.mkdirSync(path.join(inner, "web"), { recursive: true });
  fs.writeFileSync(guide.file, "%PDF-1.4 guide, first edition");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, items: { "file:offline/devices/web/guide.pdf": { file: "guide.pdf", checksum: `sha256:${sha256(Buffer.from("%PDF-1.4 guide, first edition"))}`, url, downloadedAt: "2026-10-01T00:00:00.000Z" } } }));
  const library = createLibrary(asInner, { ...quiet, now: clock("2026-10-17T12:00:00Z") });
  const row = library.status().find((item) => item.id === guide.id);
  assert.deepEqual([row.source, row.exists, row.downloadedAt], ["devices", true, "2026-10-01T00:00:00.000Z"]);
  const verified = await createLibrary(asOuter, { ...quiet, now: clock("2026-10-17T12:00:00Z") }).verify(["offline/devices/web/guide.pdf"]);
  assert.deepEqual(verified.map((item) => [item.id, item.status]), [["devices/web/guide.pdf", "ok"]]);
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.deepEqual(Object.keys(saved.items), ["file:devices/web/guide.pdf"]);

  // The checks name the entry and how to write it, as a notice.
  const { checkEnvironment } = await import("../src/setup.js");
  const notice = (await checkEnvironment(asOuter, { sources: [], index: { exists: false } }, { fetchImpl: async () => { throw new Error("offline"); } })).find((check) => check.id === "download-sources");
  assert.equal(notice.ok, true);
  assert.equal(notice.detail, 'library.downloads[0] names "offline", but its file lies in "devices" and is listed there; to say so, write "source": "devices", "file": "web/guide.pdf"; library.downloads[1] names "offline", but its file lies in "devices" and is listed there; to say so, write "source": "devices", "file": "parts/part-{n}.pdf"');
  assert.equal((await checkEnvironment(asInner, { sources: [], index: { exists: false } }, { fetchImpl: async () => { throw new Error("offline"); } })).find((check) => check.id === "download-sources"), undefined);
  // Many such entries: the first two and a count.
  const many = configWith(Array.from({ length: 6 }, (_, index) => ({ file: `devices/web/manual-${index}.pdf`, url, source: "offline" })));
  const long = (await checkEnvironment(many, { sources: [], index: { exists: false } }, { fetchImpl: async () => { throw new Error("offline"); } })).find((check) => check.id === "download-sources").detail;
  assert.match(long, /^6 entries: library\.downloads\[0\] names "offline".*"file": "web\/manual-0\.pdf"; library\.downloads\[1\] .*"file": "web\/manual-1\.pdf"; and 4 more like these$/);
});
