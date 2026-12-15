import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, discoverBooks, expandHome, normalizeConfig, sourcesInScope, zimSourceIds } from "../src/config.js";
import { checkEnvironment } from "../src/setup.js";
import { fixtureConfig, makeFixture, WIKIPEDIA_BOOK, WIKIVOYAGE_BOOK } from "./helpers.js";

const fixture = makeFixture();
after(() => fixture.cleanup());

test("expandHome", () => {
  assert.equal(expandHome("~/x"), path.join(os.homedir(), "x"));
  assert.equal(expandHome("/abs/x"), "/abs/x");
});

test("discoverBooks keeps the newest edition of each series", () => {
  const books = discoverBooks(fixture.zimDir);
  assert.deepEqual(books.map((book) => book.name).sort(), [WIKIPEDIA_BOOK, WIKIVOYAGE_BOOK]);
  assert.deepEqual(books.map((book) => book.sourceId).sort(), ["wikipedia", "wikivoyage"]);
  assert.deepEqual(discoverBooks(path.join(fixture.root, "missing")), []);
});

test("a book named after a website, or with a letter behind its edition date, is a source like any other", () => {
  const ids = zimSourceIds(["nhs.uk_en_medicines", "irp.fas.org_en_military-medicine", "diy.stackexchange.com_en_all", "cooking.stackexchange.com_en_all", "zimgit-water_en"]);
  assert.equal(ids.get("nhs.uk_en_medicines").sourceId, "nhs-uk");
  assert.equal(ids.get("irp.fas.org_en_military-medicine").sourceId, "irp-fas-org");
  assert.equal(ids.get("diy.stackexchange.com_en_all").sourceId, "diy-stackexchange-com");
  assert.equal(ids.get("cooking.stackexchange.com_en_all").sourceId, "cooking-stackexchange-com");
  assert.equal(ids.get("zimgit-water_en").sourceId, "zimgit-water");
  const zimDir = path.join(fixture.root, "zim-websites");
  fs.mkdirSync(zimDir, { recursive: true });
  // Two editions of one month: the second one, with a "b", is the newest of the same series.
  for (const name of ["nhs.uk_en_medicines_2026-09", "nhs.uk_en_medicines_2026-09b", "ready.gov_en_all_2026-10"]) fs.writeFileSync(path.join(zimDir, `${name}.zim`), "");
  assert.deepEqual(discoverBooks(zimDir).map((book) => [book.name, book.series, book.sourceId, book.language]), [
    ["nhs.uk_en_medicines_2026-09b", "nhs.uk_en_medicines", "nhs-uk", "en"],
    ["ready.gov_en_all_2026-10", "ready.gov_en_all", "ready-gov", "en"],
  ]);
  const loaded = normalizeConfig({ kiwix: { zimDir, descriptions: { "nhs-uk": "Medicines" } } });
  assert.equal(loaded.sources["nhs-uk"].type, "kiwix");
  assert.equal(loaded.sources["nhs-uk"].description, "Medicines");
  assert.ok(loaded.sources["ready-gov"]);
  // The download list takes the name without the edition, letter included.
  assert.throws(() => normalizeConfig({ kiwix: { zimDir }, library: { downloads: [{ zim: "nhs.uk_en_medicines_2026-09b" }] } }), /without the edition date \("nhs\.uk_en_medicines"\)/);
});

test("ZIM series that share a first name part get distinct source ids", async () => {
  const ids = zimSourceIds(["wikipedia_nl_all_nopic", "wikipedia_en_medicine_nopic", "wikivoyage_nl_all_maxi", "wikibooks_nl_all_maxi", "wikibooks_en_all_nopic", "wikipedia_nl_all_maxi"]);
  assert.equal(ids.get("wikivoyage_nl_all_maxi").sourceId, "wikivoyage");
  assert.equal(ids.get("wikivoyage_nl_all_maxi").reason, null);
  assert.equal(ids.get("wikipedia_en_medicine_nopic").sourceId, "wikipedia_en_medicine");
  assert.equal(ids.get("wikibooks_nl_all_maxi").sourceId, "wikibooks_nl_all");
  assert.equal(ids.get("wikibooks_en_all_nopic").sourceId, "wikibooks_en_all");
  // Two flavours of the same book keep their full series.
  assert.equal(ids.get("wikipedia_nl_all_nopic").sourceId, "wikipedia_nl_all_nopic");
  assert.match(ids.get("wikibooks_nl_all_maxi").reason, /wikibooks_en_all_nopic also starts with "wikibooks"/);

  const zimDir = path.join(fixture.root, "zim-collisions");
  fs.mkdirSync(zimDir, { recursive: true });
  for (const name of ["wikipedia_nl_all_nopic_2026-04", "wikipedia_en_medicine_nopic_2026-09", "wikivoyage_nl_all_maxi_2026-09"]) fs.writeFileSync(path.join(zimDir, `${name}.zim`), "");
  assert.deepEqual(discoverBooks(zimDir).map((book) => [book.series, book.sourceId]), [["wikipedia_en_medicine_nopic", "wikipedia_en_medicine"], ["wikipedia_nl_all_nopic", "wikipedia_nl_all"], ["wikivoyage_nl_all_maxi", "wikivoyage"]]);
  const config = normalizeConfig({ kiwix: { zimDir, descriptions: { wikipedia_en_medicine: "WikiMed: medical articles" }, private: ["wikipedia_nl_all"] } });
  assert.deepEqual(Object.keys(config.sources).sort(), ["wikipedia_en_medicine", "wikipedia_nl_all", "wikivoyage"]);
  assert.equal(config.sources.wikipedia_en_medicine.description, "WikiMed: medical articles");
  assert.equal(config.sources.wikipedia_nl_all.private, true);
  assert.equal(config.sources.wikivoyage.private, false);
  assert.equal(config.sources.wikipedia_en_medicine.language, "en");
  assert.equal(config.sources.wikipedia_nl_all.language, "nl");
  // doctor and the Environment tab say why the id is longer than usual.
  const checks = await checkEnvironment(config, { index: { exists: false }, sources: [] }, { platform: "linux" });
  assert.match(checks.find((check) => check.id === "source:wikipedia_en_medicine").detail, /named "wikipedia_en_medicine" because wikipedia_nl_all_nopic also starts with "wikipedia".*kiwix\.descriptions/);
  assert.doesNotMatch(checks.find((check) => check.id === "source:wikivoyage").detail, /because/);
  assert.equal(checks.find((check) => check.id === "kiwix-keys"), undefined);
  // A key that no source covers any more (the id changed when the second book arrived) is a warning, not a silent fallback.
  const stale = normalizeConfig({ kiwix: { zimDir, descriptions: { wikipedia: "Wikipedia" }, private: ["wikivoyage", "gone"] } });
  assert.deepEqual(stale.kiwix.staleKeys, ["gone", "wikipedia"]);
  const staleCheck = (await checkEnvironment(stale, { index: { exists: false }, sources: [] }, { platform: "linux" })).find((check) => check.id === "kiwix-keys");
  assert.equal(staleCheck.ok, false);
  assert.match(staleCheck.detail, /name gone, wikipedia, which is not a ZIM source \(the sources are wikipedia_en_medicine, wikipedia_nl_all, wikivoyage\)/);
});

test("normalizeConfig derives sources for documents, ZIM books and maps", () => {
  const config = fixtureConfig(fixture);
  assert.deepEqual(Object.keys(config.sources).sort(), ["library", "maps", "wiki", "wikipedia", "wikivoyage"]);
  assert.equal(config.sources.library.type, "documents");
  assert.equal(config.sources.wikipedia.type, "kiwix");
  assert.equal(config.sources.maps.type, "maps");
  assert.equal(config.indexPath, path.join(fixture.root, "data", "index.sqlite"));
  assert.equal(config.embedding.model, "none");
});

test("chat.sourceNames: a name and a line per source for the readers of the chat page", async () => {
  const named = fixtureConfig(fixture, { chat: { sourceNames: {
    library: { name: "  House   manuals ", about: "First aid,\nappliances and the emergency plan", group: " House  and garden " },
    wikipedia: { name: "Wikipedia" },
    maps: { group: "Maps" },
    "not-downloaded-yet": { name: "A book that comes later", about: "Kept until the book is there" },
    wiki: { name: "", about: "  " },
  } } });
  assert.deepEqual(named.chat.sourceNames, {
    library: { name: "House manuals", about: "First aid, appliances and the emergency plan", group: "House and garden" },
    wikipedia: { name: "Wikipedia" },
    maps: { group: "Maps" },
    "not-downloaded-yet": { name: "A book that comes later", about: "Kept until the book is there" },
  });
  assert.deepEqual(fixtureConfig(fixture).chat.sourceNames, {});
  assert.equal(fixtureConfig(fixture, { chat: { sourceNames: { library: { name: "n".repeat(200), about: "a".repeat(500) } } } }).chat.sourceNames.library.name.length, 60);
  assert.equal(fixtureConfig(fixture, { chat: { sourceNames: { library: { about: "a".repeat(500) } } } }).chat.sourceNames.library.about.length, 120);
  assert.throws(() => fixtureConfig(fixture, { chat: { sourceNames: { library: "House manuals" } } }), /chat\.sourceNames\.library must be an object/);
  assert.throws(() => fixtureConfig(fixture, { chat: { sourceNames: { library: { name: 7 } } } }), /chat\.sourceNames\.library\.name must be text/);
  assert.throws(() => fixtureConfig(fixture, { chat: { sourceNames: ["library"] } }), /chat\.sourceNames must be an object/);
  assert.equal(fixtureConfig(fixture, { chat: { sourceNames: { library: { group: "g".repeat(90) } } } }).chat.sourceNames.library.group.length, 40);
  // The checks name the sources that have no name for readers yet, as a notice.
  const find = (checks) => checks.find((check) => check.id === "source-names");
  const status = { sources: [], index: { exists: false } };
  const some = find(await checkEnvironment(named, status, { fetchImpl: async () => { throw new Error("offline"); } }));
  assert.equal(some.ok, true);
  assert.equal(some.detail, "no name on the chat page yet for: wiki, wikivoyage, maps; give each a name and a line under Library (chat.sourceNames)");
  const all = fixtureConfig(fixture, { chat: { sourceNames: Object.fromEntries(["library", "wiki", "wikipedia", "wikivoyage", "maps"].map((id) => [id, { name: id.toUpperCase() }])) } });
  assert.equal(find(await checkEnvironment(all, status, { fetchImpl: async () => { throw new Error("offline"); } })).detail, "every source has a name on the chat page");
  assert.equal(find(await checkEnvironment(fixtureConfig(fixture, { server: { port: 0, chatPage: false } }), status, { fetchImpl: async () => { throw new Error("offline"); } })), undefined);
});

test("sourcesInScope hides private sources from the public scope", () => {
  const config = fixtureConfig(fixture);
  assert.ok(sourcesInScope(config, "all").some((source) => source.id === "wiki"));
  assert.ok(!sourcesInScope(config, "public").some((source) => source.id === "wiki"));
});

test("relative paths are resolved against the config file", () => {
  const config = normalizeConfig({ dataDir: "data", sources: { docs: { path: "docs" } } }, { configPath: "/etc/arviro/config.json" });
  assert.equal(config.sources.docs.root, "/etc/arviro/docs");
  assert.equal(config.dataDir, "/etc/arviro/data");
});

test("a source folder inside another source is recorded, and two sources cannot share a folder", () => {
  const config = normalizeConfig({ sources: {
    library: { path: fixture.library },
    notes: { path: path.join(fixture.library, "manuals"), private: true },
    wiki: { path: fixture.wiki },
  } });
  assert.deepEqual(config.sources.library.nested, [path.join(fixture.library, "manuals")]);
  assert.deepEqual(config.sources.notes.nested, []);
  assert.deepEqual(config.sources.wiki.nested, []);
  assert.throws(() => normalizeConfig({ sources: { a: { path: fixture.wiki }, b: { path: `${fixture.wiki}/` } } }), /use the same folder/);
});

test("each endpoint has its own optional token", () => {
  const config = normalizeConfig({ server: { authToken: "full", publicToken: "public" } });
  assert.equal(config.server.authToken, "full");
  assert.equal(config.server.publicToken, "public");
  assert.equal(normalizeConfig({}).server.authToken, null);
});

test("doctor says where conversations are saved, and when that is a public source", async () => {
  const withRemember = (remember) => normalizeConfig({ sources: { library: { path: "x" }, notes: { path: "y", private: true } }, embedding: { provider: "none" }, chat: { remember } });
  const report = async (remember) => (await checkEnvironment(withRemember(remember), { index: { exists: false }, sources: [] }, { platform: "linux" })).find((check) => check.id === "remember");
  assert.equal(await report(undefined), undefined);
  const apart = await report({ all: "notes", public: "library" });
  assert.equal(apart.ok, true);
  assert.equal(apart.detail, "with all sources: saved in notes (private); with the public sources: saved in library (public)");
  const together = await report({ all: "library", public: "library" });
  assert.equal(together.ok, true);
  assert.match(together.detail, /mind that library is not private: whoever can use the public endpoints can find the conversations held with all sources/);
});

test("the example configuration in the repository is valid", () => {
  const examplePath = fileURLToPath(new URL("../arviro.config.example.json", import.meta.url));
  const config = normalizeConfig(JSON.parse(fs.readFileSync(examplePath, "utf8")), { configPath: examplePath });
  for (const id of ["library", "notes"]) assert.ok(config.sources[id], id);
  assert.equal(config.sources.notes.private, true);
  assert.equal(config.server.host, "127.0.0.1");
  // The example chooses no content for the owner: no map, no downloads; the admin page is where that happens.
  assert.equal(config.sources.maps, undefined);
  assert.deepEqual(config.library.downloads, []);
  assert.equal(config.chat.assistantName, "the assistant");
  assert.equal(config.chat.check, "not-found", "the check round runs after a \"not found\" answer unless the owner chooses otherwise");
  assert.deepEqual(config.chat.remember, {}, "conversations are not saved unless the owner says where");
});

test("invalid configurations are rejected with a clear message", () => {
  assert.throws(() => normalizeConfig({ sources: { library: { path: "x" } }, chat: { check: "sometimes" } }), /chat\.check must be "off", "not-found" or "always"/);
  assert.equal(normalizeConfig({ sources: { library: { path: "x" } }, chat: { check: "always" } }).chat.check, "always");
  // Thinking in the check round follows the chat's settings unless it gets its own.
  const plain = normalizeConfig({ sources: { library: { path: "x" } }, chat: { thinkBudget: 1500 } }).chat;
  assert.equal(plain.checkThink, null);
  assert.equal(plain.checkThinkBudget, 1500);
  const own = normalizeConfig({ sources: { library: { path: "x" } }, chat: { checkThink: false, checkThinkBudget: 800 } }).chat;
  assert.equal(own.checkThink, false);
  assert.equal(own.checkThinkBudget, 800);
  assert.throws(() => normalizeConfig({ sources: { library: { path: "x" } }, chat: { checkThinkBudget: -1 } }), /chat\.checkThinkBudget/);
  // Thinking is on, off, or a level by name for a model that has levels.
  const think = (value) => normalizeConfig({ sources: { library: { path: "x" } }, chat: { think: value, checkThink: value } }).chat;
  assert.equal(think(undefined).think, null);
  assert.equal(think(true).think, true);
  assert.equal(think(false).think, false);
  assert.equal(think("false").think, false, "off as text is off, not a level");
  assert.equal(think("XHigh").think, "xhigh");
  assert.equal(think("low").checkThink, "low");
  assert.throws(() => think("very high"), /chat\.think is true, false, or the name of a thinking level/);
  assert.throws(() => normalizeConfig({ sources: { library: { path: "x" } }, chat: { checkThink: "x-1" } }), /chat\.checkThink is true, false/);
  // chat.remember names, per scope, a document source for the conversations.
  const remember = (value, extra = {}) => normalizeConfig({ sources: { library: { path: "x" }, notes: { path: "y", private: true } }, chat: { remember: value }, ...extra }).chat.remember;
  assert.deepEqual(remember(undefined), {});
  assert.deepEqual(remember({ all: "notes", public: "library" }), { all: "notes", public: "library" });
  assert.deepEqual(remember({ all: "notes", public: null }), { all: "notes" });
  assert.throws(() => remember("notes"), /chat\.remember must be an object/);
  assert.throws(() => remember({ everyone: "notes" }), /chat\.remember\.everyone: the scopes are "all" and "public"/);
  assert.throws(() => remember({ all: "diary" }), /chat\.remember\.all: "diary" is not a document source/);
  assert.throws(() => remember({ public: "wikivoyage" }, { kiwix: { zimDir: fixture.zimDir } }), /chat\.remember\.public: "wikivoyage" is not a document source/);
  assert.throws(() => normalizeConfig({ sources: { "Bad Id": { path: "x" } } }), ConfigError);
  assert.throws(() => normalizeConfig({ sources: { maps: { path: "x" } } }), /reserved/);
  assert.throws(() => normalizeConfig({ sources: { docs: {} } }), /path is required/);
  assert.throws(() => normalizeConfig({ sources: { wikipedia: { path: "x" } }, kiwix: { zimDir: fixture.zimDir } }), /both a document source and a ZIM file/);
  assert.throws(() => normalizeConfig({ embedding: { provider: "magic" } }), ConfigError);
  assert.throws(() => normalizeConfig({ embedding: { dimensions: 0.5 } }), /dimensions/);
  assert.throws(() => normalizeConfig({ search: { queryExpansions: [["(", "x"]] } }), /regular expression/);
});
