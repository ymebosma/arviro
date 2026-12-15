import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createArviro } from "../src/arviro.js";
import { articleLines, parseSearchXml, refreshTarget } from "../src/kiwix.js";
import { UserInputError } from "../src/text.js";
import { conceptEmbedder, fixtureConfig, makeFixture, MDWIKI_BOOK, startFakeKiwix, WIKIPEDIA_BOOK, WIKIVOYAGE_BOOK } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";

const fixture = makeFixture();
let fake;
let arviro;

before(async () => {
  fake = await startFakeKiwix();
  arviro = createArviro(fixtureConfig(fixture, { kiwix: { zimDir: fixture.zimDir, port: fake.port } }));
});
after(async () => {
  arviro.close();
  await fake.close();
  fixture.cleanup();
});

test("parseSearchXml reads title, link and snippet", () => {
  const xml = `<rss><channel><title>Search: x</title>
    <item><title>Tom &amp; Jerry</title><link>/kiwix/content/book/Tom_%26_Jerry</link>
      <description>...a <b>cat</b> &amp; a mouse...</description><book><title>Wikipedia</title></book></item>
    <item><title>No link</title></item><item><title>Unclosed</title><link>/x</link></channel></rss>`;
  assert.deepEqual(parseSearchXml(xml), [{ title: "Tom & Jerry", link: "/kiwix/content/book/Tom_%26_Jerry", snippet: "...a cat & a mouse..." }]);
  const started = Date.now();
  assert.deepEqual(parseSearchXml("<item>".repeat(200_000)), []);
  assert.ok(Date.now() - started < 1000);
});

test("articleLines turns block elements into lines", () => {
  assert.deepEqual(articleLines("<html><head><title>T</title></head><body><h1>Kop</h1><p>Een  alinea.</p><ul><li>punt</li></ul></body></html>"), ["Kop", "Een alinea.", "punt"]);
});

test("search covers only the books of the chosen source", async () => {
  const wikipedia = await arviro.search({ source: "wikipedia", query: "Waar ligt Gouda?" });
  assert.deepEqual(wikipedia.results.map((hit) => hit.read), [{ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/Gouda` }]);
  const wikivoyage = await arviro.search({ source: "wikivoyage", query: "Waar ligt Gouda?" });
  assert.deepEqual(wikivoyage.results.map((hit) => hit.read.path), [`/kiwix/content/${WIKIVOYAGE_BOOK}/Gouda`]);
  assert.ok(fake.requests.every((request) => !request.includes("2025-01")), "the older edition is not queried");
});

test("an English book gets the Dutch-to-English expansions, says its language, and hints when nothing is found", async () => {
  const zimDir = path.join(fixture.root, "zim-english");
  fs.mkdirSync(zimDir, { recursive: true });
  fs.writeFileSync(path.join(zimDir, `${MDWIKI_BOOK}.zim`), "");
  const english = createArviro(fixtureConfig(fixture, { kiwix: { zimDir, port: fake.port } }));
  try {
    const source = english.sources("all").find((candidate) => candidate.id === "mdwiki");
    assert.equal(source.language, "en");
    assert.equal(arviro.sources("all").find((candidate) => candidate.id === "wikipedia").language, "nl");
    fake.requests.length = 0;
    const found = await english.search({ source: "mdwiki", query: "eerste hulp bij uitdroging" });
    assert.deepEqual(found.results.map((hit) => hit.title), ["Dehydration"]);
    assert.ok(fake.requests.some((line) => line.includes("pattern=") && /first/.test(decodeURIComponent(line))), fake.requests.join("\n"));
    assert.equal(found.warnings, undefined, "a question whose language cannot be told gets no warning");
    // A plainly Dutch question to an English book finds something (noise, mostly) and is told to search in English.
    const dutchQuestion = await english.search({ source: "mdwiki", query: "wat zijn de tekenen van uitdroging bij kinderen" });
    assert.deepEqual(dutchQuestion.warnings, ["This source is in English; search again with English words."]);
    const englishQuestion = await arviro.search({ source: "wikipedia", query: "where is the cheese market of Gouda" });
    assert.deepEqual(englishQuestion.results.map((hit) => hit.title), ["Gouda"]);
    assert.deepEqual(englishQuestion.warnings, ["This source is in Dutch; search again with Dutch words."]);
    const nothing = await english.search({ source: "mdwiki", query: "waar is de kaasmarkt" });
    assert.deepEqual(nothing.results, []);
    assert.deepEqual(nothing.warnings, ["This source is in English; search again with English words."]);
    // A Dutch book is searched as it is, and a miss there gets no hint about English.
    const dutch = await arviro.search({ source: "wikipedia", query: "waar is de kaasmarkt" });
    assert.deepEqual(dutch.warnings, ["This source is in Dutch; search again with Dutch words."]);
  } finally {
    english.close();
  }
});

test("who-is questions are verified, ambiguous or not found", async () => {
  const verified = await arviro.search({ source: "wikipedia", query: "Ken je Gregor Kobel?" });
  assert.equal(verified.evidence.status, "verified");
  assert.deepEqual(verified.evidence.requiredSource, { source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/Gregor_Kobel` });

  const typo = await arviro.search({ source: "wikipedia", query: "Wie is Gregor Kobelx?" });
  assert.equal(typo.evidence.status, "ambiguous");
  assert.deepEqual(typo.evidence.candidates.map((item) => item.title), ["Gregor Kobel"]);

  const unknown = await arviro.search({ source: "wikipedia", query: "Wie is Zzqxv Nietbestaand?" });
  assert.equal(unknown.evidence.status, "not_found");
  assert.equal(unknown.results.length, 0);

  // The advice that comes with the results follows the verdict.
  assert.match(verified.resultPolicy, /Answer only from that source/);
  assert.match(typo.resultPolicy, /ask the user which of evidence\.candidates/);
  assert.match(unknown.resultPolicy, /cannot confirm/);
});

test("an article is read as numbered lines", async () => {
  const result = await arviro.read({ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/Gregor_Kobel` });
  assert.deepEqual(result.text.split("\n"), [
    "source: wikipedia",
    `path: /kiwix/content/${WIKIPEDIA_BOOK}/Gregor_Kobel`,
    "title: Gregor Kobel",
    "lines: 1-3 of 3",
    "1: Gregor Kobel",
    "2: Gregor Kobel is een Zwitsers voetballer die als doelman speelt.",
    "3: Tweede alinea.",
  ]);
});

test("an article whose title contains dots can be found and read", async () => {
  const found = await arviro.search({ source: "wikipedia", query: "Hollywood film" });
  const { read } = found.results[0];
  assert.equal(read.path, `/kiwix/content/${WIKIPEDIA_BOOK}/Once_Upon_a_Time..._in_Hollywood`);
  assert.match((await arviro.read(read)).text, /title: Once Upon a Time\.\.\. in Hollywood/);
});

test("only article links of the source's own books can be read", async () => {
  const attempts = [
    `/kiwix/content/${WIKIVOYAGE_BOOK}/Gouda`, // a book of another source
    `/kiwix/content/${WIKIPEDIA_BOOK}/../../etc/passwd`,
    `/kiwix/content/${WIKIPEDIA_BOOK}/%2e%2e/%2e%2e/secret`,
    `/kiwix/content/${WIKIPEDIA_BOOK}/..%2f..%2fsecret`,
    `/kiwix/content/${WIKIPEDIA_BOOK}/..\\..\\secret`,
    `/kiwix/content/${WIKIPEDIA_BOOK}/`,
    "/kiwix/search?pattern=x",
    "http://example.com/kiwix/content/x/y",
    `//example.com/kiwix/content/${WIKIPEDIA_BOOK}/Gouda`,
    "",
  ];
  for (const attempt of attempts) {
    await assert.rejects(arviro.read({ source: "wikipedia", path: attempt }), UserInputError, attempt);
  }
  await assert.rejects(arviro.read({ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/Does_not_exist` }), /does not exist/);
});

test("a redirect that a book holds as a page is followed, inside the books of the source", async () => {
  const book = `/kiwix/content/${WIKIPEDIA_BOOK}`;
  // The page it leads to is shown, from the section the redirect names, and the result says which page that is.
  const led = await arviro.read({ source: "wikipedia", path: `${book}/Zuurdesembrood` });
  assert.deepEqual(led.text.split("\n"), [
    "source: wikipedia",
    `path: ${book}/Brood`,
    "title: Brood",
    'note: the link leads on to this page, section "Zuurdesembroden"; read on with this path',
    "lines: 3-4 of 4",
    "3: Zuurdesembroden",
    "4: Voed de starter met 50 gram meel.",
  ]);
  // A later part of the page is read by its offset, as any page.
  const top = await arviro.read({ source: "wikipedia", path: `${book}/Zuurdesembrood`, offset: 2, limit: 1 });
  assert.deepEqual(top.text.split("\n").slice(3), ["note: the link leads on to this page; read on with this path", "lines: 2-2 of 4", "2: Brood wordt gebakken van meel en water.", "more: continue with offset 3"]);
  // Two redirects in a row; without a section the page starts at its top.
  const twice = await arviro.read({ source: "wikipedia", path: `${book}/Desem` });
  assert.match(twice.text, new RegExp(`^source: wikipedia\\npath: ${book}/Brood\\ntitle: Brood\\nnote: the link leads on to this page, section "Zuurdesembroden"`));
  // A circle, a target outside the server, in a book of another source, or one that does not exist: the page as it is.
  for (const [name, title] of [["Kring_A", "Kring B"], ["Naar_buiten", "Naar buiten"], ["Naar_ander_boek", "Naar ander boek"], ["Naar_niets", "Naar niets"]]) {
    const stays = await arviro.read({ source: "wikipedia", path: `${book}/${name}` });
    assert.match(stays.text, new RegExp(`\\ntitle: ${title}\\n`), name);
    assert.doesNotMatch(stays.text, /Dehydration|dry mouth/, name);
  }
  assert.ok(!fake.requests.some((request) => request.includes("example.org") || request.includes(`${MDWIKI_BOOK}/Dehydration`)), "nothing outside the source's books was asked for");
  // A page that is read directly has no note.
  assert.doesNotMatch((await arviro.read({ source: "wikipedia", path: `${book}/Brood` })).text, /note:/);
});

test("refreshTarget reads the target of a redirect page and nothing else", () => {
  assert.equal(refreshTarget(`<html><head><title>T</title><meta http-equiv="refresh" content="0;URL='./Cookbook:Bread#Sourdough_Breads'" /></head></html>`), "./Cookbook:Bread#Sourdough_Breads");
  assert.equal(refreshTarget(`<META HTTP-EQUIV='Refresh' CONTENT='0; url="Other_page"'>`), "Other_page");
  assert.equal(refreshTarget(`<meta charset="utf-8"><meta content="0;url=Other" http-equiv="refresh">`), "Other");
  assert.equal(refreshTarget(`<meta http-equiv=refresh content=0;url=Other>`), "Other");
  assert.equal(refreshTarget(`<meta name="description" content="see url=Other"><p>http-equiv refresh url=Elsewhere</p>`), null);
  assert.equal(refreshTarget(`<meta http-equiv="refresh" content="30">`), null);
  assert.equal(refreshTarget(""), null);
  // Only the head of a page is looked at, and a page of unclosed tags costs little.
  assert.equal(refreshTarget(`${"x".repeat(9000)}<meta http-equiv="refresh" content="0;url=Late">`), null);
  const started = Date.now();
  refreshTarget("<meta ".repeat(200_000));
  refreshTarget(`<meta http-equiv="refresh" ${"content ".repeat(100_000)}`);
  assert.ok(Date.now() - started < 1000);
});

test("a PDF or picture inside a book is refused in words, not returned as bytes", async () => {
  const pdf = arviro.read({ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/manuals/first-aid.pdf` });
  await assert.rejects(pdf, (error) => error instanceof UserInputError && /^This is a PDF file inside the book, not an article, and cannot be read here\. Use another result of search_library\.$/.test(error.message));
  const picture = arviro.read({ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/pictures/splint.png` });
  await assert.rejects(picture, (error) => error instanceof UserInputError && /^This is a file inside the book, not an article/.test(error.message));
});

test("a question with many names leads to a bounded number of searches", async () => {
  const before = fake.requests.length;
  const names = Array.from({ length: 60 }, (_, index) => `Naam${String.fromCharCode(65 + (index % 26))}${index}`).join(" ");
  await arviro.search({ source: "wikipedia", query: `Wat weet je over ${names}`.slice(0, 500) });
  const searches = fake.requests.slice(before).filter((request) => request.startsWith("/kiwix/search"));
  assert.ok(searches.length <= 8, `${searches.length} searches`);
});

test("results are re-ranked by meaning when embeddings are available", async () => {
  const embedder = conceptEmbedder([["doelman", "keeper"], ["gemeente"], ["unused"]]);
  const ranked = createArviro(fixtureConfig(fixture, { kiwix: { zimDir: fixture.zimDir, port: fake.port } }), { embedder });
  try {
    // "Kobel" and "Gouda" are both found by pattern; the question is about a keeper.
    const found = await ranked.search({ source: "wikipedia", query: "keeper Kobel Gouda" });
    assert.deepEqual(found.results.map((hit) => hit.title), ["Gregor Kobel", "Gouda"]);
    assert.equal(found.warnings, undefined);
  } finally {
    ranked.close();
  }
});

test("without kiwix-serve the source is reported as unavailable", async () => {
  const offline = createArviro(fixtureConfig(fixture));
  try {
    const found = await offline.search({ source: "wikipedia", query: "Ken je Gregor Kobel?" });
    assert.equal(found.results.length, 0);
    assert.equal(found.evidence.status, "unavailable");
    assert.deepEqual(found.warnings, ["wikipedia is not available: Kiwix books cannot be read: kiwix-serve is not installed."]);
    assert.match(found.resultPolicy, /could not be searched/);
    await assert.rejects(offline.read({ source: "wikipedia", path: `/kiwix/content/${WIKIPEDIA_BOOK}/Gouda` }), /kiwix-serve is not installed/);
  } finally {
    offline.close();
  }
});
