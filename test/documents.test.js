import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { createArviro, expandQuery, inferPrefix } from "../src/arviro.js";
import { normalizeConfig } from "../src/config.js";
import { createEmbedder, PREFIX } from "../src/embeddings.js";
import { buildIndex, listDocuments } from "../src/indexer.js";
import { UserInputError } from "../src/text.js";
import { formatPlaces, formatPlacesSummary, formatReplay, measurePlaces, replayPlaces, summarizePlaces } from "../src/eval.js";
import { conceptEmbedder, fixtureConfig, makeFixture } from "./helpers.js";
import { DatabaseSync } from "node:sqlite";

const fixture = makeFixture();
const config = fixtureConfig(fixture);
const embedder = createEmbedder(config.embedding);
let arviro;
let firstBuild;

before(async () => {
  firstBuild = await buildIndex(config, embedder);
  arviro = createArviro(config);
});
after(() => {
  arviro.close();
  fixture.cleanup();
});

/** A separate fixture with its own index, for tests that change files or settings. */
async function withFixture(prepare, work) {
  const own = makeFixture();
  let ownArviro = null;
  try {
    const { config: ownConfig, embedder: ownEmbedder = createEmbedder(ownConfig.embedding) } = await prepare(own);
    const summary = await buildIndex(ownConfig, ownEmbedder);
    ownArviro = createArviro(ownConfig, { embedder: ownEmbedder });
    await work({ fixture: own, config: ownConfig, embedder: ownEmbedder, arviro: ownArviro, summary });
  } finally {
    ownArviro?.close();
    own.cleanup();
  }
}

test("listDocuments skips hidden, excluded and duplicate files", () => {
  const { items, incomplete } = listDocuments(config);
  assert.deepEqual(items.map((item) => `${item.corpus}/${item.relative}`), [
    "library/guides/documents/emergency-guide.pdf",
    "library/manuals/checklist.pdf",
    "library/manuals/first-aid.md",
    "library/manuals/water.txt",
    "library/web/standalone.html",
    "library/web/twin.txt",
    "wiki/family/grandmother.md",
  ]);
  assert.equal(incomplete.size, 0);
});

test("the first build indexes everything, a second build nothing", async () => {
  assert.equal(firstBuild.documents.indexed, 7);
  assert.equal(firstBuild.maps[0].objects, 8);
  const second = await buildIndex(config, embedder);
  assert.equal(second.documents.indexed, 0);
  assert.equal(second.documents.unchanged, 7);
  assert.equal(second.maps[0].unchanged, true);
});

test("search finds a passage and returns ready-made read arguments", async () => {
  const found = await arviro.search({ source: "library", query: "How long should I cool a burn?" });
  assert.equal(found.source, "library");
  assert.equal(found.results[0].title, "First aid at home");
  assert.deepEqual(found.results[0].read, { source: "library", path: "manuals/first-aid.md", offset: 1 });
  assert.match(found.resultPolicy, /read_document/);
  assert.equal(found.evidence, undefined);
});

test("a PDF with a text copy is cited as the PDF, with its page", async () => {
  const found = await arviro.search({ source: "library", query: "evacuation routes meeting point" });
  const [hit] = found.results;
  assert.equal(hit.kind, "pdf");
  assert.equal(hit.page, 2);
  assert.deepEqual(hit.read, { source: "library", path: "guides/documents/emergency-guide.pdf", offset: 2 });
});

test("a PDF without a text copy is converted with pdftotext, without layout padding", async () => {
  const found = await arviro.search({ source: "library", query: "spare batteries", pathPrefix: "manuals" });
  const hit = found.results.find((item) => item.read.path === "manuals/checklist.pdf");
  assert.equal(hit.kind, "pdf");
  assert.match(hit.excerpt, /^Checklist page \d: torch, radio and spare batteries\n {2}item {2}one$/);
});

test("pathPrefix filters by folder, including the folder of the text copy", async () => {
  const inDocuments = await arviro.search({ source: "library", query: "battery radio torch", pathPrefix: "guides/documents" });
  const inText = await arviro.search({ source: "library", query: "battery radio torch", pathPrefix: "guides/text" });
  const elsewhere = await arviro.search({ source: "library", query: "battery radio torch", pathPrefix: "web" });
  assert.equal(inDocuments.results.length, 1);
  assert.equal(inText.results.length, 1);
  assert.equal(inText.appliedPathPrefix, "guides/text");
  assert.equal(elsewhere.results.length, 0);
  // Nothing in a folder says nothing about the rest of the source.
  assert.equal(elsewhere.resultPolicy, "Nothing relevant was found in this folder or document with these words. Search it with other words, or search the whole source without `pathPrefix`. Do not repeat this search.");
  // Nothing in a source: on to another source that could have it, or say so; no leave is asked of the user.
  const nowhere = await arviro.search({ source: "library", query: "zzzzqqqq xxxxyyyy" });
  assert.equal(nowhere.results.length, 0);
  assert.equal(nowhere.resultPolicy, "Nothing relevant was found in this source. If another source could have the answer, search that one. If none could, tell the user that it is not in the library and where you searched. Do not repeat this search.");
  await assert.rejects(arviro.search({ source: "library", query: "radio", pathPrefix: "../wiki" }), UserInputError);
});

test("pathPrefix matches whole folder names, in any letter case, or one exact file", async () => {
  const partial = await arviro.search({ source: "library", query: "battery radio torch", pathPrefix: "gui" });
  const upper = await arviro.search({ source: "library", query: "battery radio torch", pathPrefix: "GUIDES" });
  const file = await arviro.search({ source: "library", query: "bandages", pathPrefix: "manuals/first-aid.md" });
  assert.equal(partial.results.length, 0);
  assert.equal(upper.results.length, 1);
  assert.deepEqual(file.results.map((hit) => hit.read.path), ["manuals/first-aid.md"]);
});

test("a route narrows the search, and is dropped when it finds nothing", async () => {
  assert.equal(inferPrefix(config.sources.library.routes, "Where are the BANDAGEs?"), "manuals");
  const routed = await arviro.search({ source: "library", query: "first aid kit contents" });
  assert.equal(routed.appliedPathPrefix, "manuals");
  // "medical" routes to manuals/, where nothing matches; the search then covers the whole source.
  const fallback = await arviro.search({ source: "library", query: "medical candles" });
  assert.equal(fallback.appliedPathPrefix, undefined);
  assert.ok(fallback.results.some((hit) => hit.read.path === "web/twin.txt"));
});

test("expandQuery adds the configured cross-language terms", () => {
  assert.equal(expandQuery("Wat doe ik bij een brandwond?", config.search.queryExpansions), "Wat doe ik bij een brandwond?\nburn burns");
  assert.equal(expandQuery("Hoe laat is het?", config.search.queryExpansions), "Hoe laat is het?");
});

test("a Dutch question finds an English document through query expansion", async () => {
  const found = await arviro.search({ source: "library", query: "Wat doe ik bij een brandwond?" });
  assert.equal(found.results[0].read.path, "manuals/first-aid.md");
});

test("private sources are only visible in the full scope", async () => {
  const found = await arviro.search({ source: "wiki", query: "family bakery diary" });
  assert.equal(found.results[0].title, "Grandmother Anna");
  await assert.rejects(arviro.search({ source: "wiki", query: "family bakery diary" }, "public"), /Unknown source "wiki"/);
  await assert.rejects(arviro.read({ source: "wiki", path: "family/grandmother.md" }, "public"), /Unknown source/);
  assert.deepEqual(arviro.sources("public").map((source) => source.id).sort(), ["library", "maps", "wikipedia", "wikivoyage"]);
});

test("an exactly matching title verifies a who-is question", async () => {
  const verified = await arviro.search({ source: "wiki", query: "Who is Grandmother Anna?" });
  assert.equal(verified.evidence.status, "verified");
  assert.deepEqual(verified.evidence.requiredSource, { source: "wiki", path: "family/grandmother.md" });
  const unknown = await arviro.search({ source: "wiki", query: "Who is Zzqxv Nobody?" });
  assert.equal(unknown.evidence.status, "not_found");
});

test("input limits", async () => {
  await assert.rejects(arviro.search({ source: "library", query: "x" }), UserInputError);
  await assert.rejects(arviro.search({ source: "library", query: "x".repeat(501) }), UserInputError);
  await assert.rejects(arviro.search({ source: "nope", query: "water" }), /Available sources: library, wiki/);
  const limited = await arviro.search({ source: "library", query: "water storm candles bandages radio", limit: 2 });
  assert.equal(limited.results.length, 2);
  const onlyStopwords = await arviro.search({ source: "library", query: "what is the" });
  assert.equal(onlyStopwords.results.length, 0);
});

test("status reports sources and index contents", () => {
  const status = arviro.status();
  assert.equal(status.index.buildStatus, "ready");
  assert.deepEqual(status.index.documents.map((row) => row.source), ["library", "wiki"]);
  assert.deepEqual(status.index.maps, [{ region: "test", objects: 8 }]);
  assert.equal(status.index.dimensions, 0);
});

test("changed and removed files are picked up by the next build", async () => {
  await withFixture((own) => ({ config: fixtureConfig(own) }), async ({ fixture: own, config: ownConfig, embedder: ownEmbedder, arviro: ownArviro }) => {
    fs.writeFileSync(path.join(own.library, "manuals/water.txt"), "Rainwater\n\nCollect rainwater in a clean barrel and filter it before use.\n");
    fs.rmSync(path.join(own.library, "web/standalone.html"));
    const summary = await buildIndex(ownConfig, ownEmbedder);
    assert.equal(summary.documents.indexed, 1);
    assert.equal(summary.documents.removed, 1);
    // The running application sees the new index without a restart.
    const rain = await ownArviro.search({ source: "library", query: "rainwater barrel" });
    assert.equal(rain.results[0].read.path, "manuals/water.txt");
    const storm = await ownArviro.search({ source: "library", query: "storm shutters" });
    assert.equal(storm.results.length, 0);
  });
});

test("a source folder that is missing during a build keeps its documents in the index", async () => {
  await withFixture((own) => ({ config: fixtureConfig(own) }), async ({ fixture: own, config: ownConfig, embedder: ownEmbedder, arviro: ownArviro }) => {
    fs.renameSync(own.wiki, `${own.wiki}-unmounted`);
    const logged = [];
    const summary = await buildIndex(ownConfig, ownEmbedder, { log: (message) => logged.push(message) });
    assert.deepEqual(summary.documents.incomplete, ["wiki"]);
    assert.equal(summary.documents.removed, 0);
    assert.ok(logged.some((message) => /nothing was removed from: wiki/.test(message)));
    const found = await ownArviro.search({ source: "wiki", query: "family bakery diary" });
    assert.equal(found.results.length, 1);
    await assert.rejects(ownArviro.read(found.results[0].read), /folder of this source is not available/);
  });
});

test("a file that cannot be converted is skipped without stopping the build", async () => {
  await withFixture((own) => ({ config: fixtureConfig(own, { tools: { pdftotext: path.join(own.root, "bin/pdftotext-broken"), osmium: false, kiwixServe: false } }) }), async ({ summary, fixture: own }) => {
    assert.equal(summary.documents.skipped, 1);
    assert.equal(summary.documents.indexed, 6);
    assert.ok(!JSON.stringify(summary).includes(own.root));
  });
});

test("form feeds and old Mac line endings in plain text do not confuse line numbers", async () => {
  await withFixture((own) => {
    fs.writeFileSync(path.join(own.library, "manuals/notes.txt"), `first paragraph about lanterns and oil\n\fsecond paragraph about wicks and matches\n`);
    fs.writeFileSync(path.join(own.library, "manuals/classic.txt"), Array.from({ length: 30 }, (_, index) => `classic line ${index + 1} about telegraph keys`).join("\r"));
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro }) => {
    const notes = await ownArviro.search({ source: "library", query: "wicks matches", pathPrefix: "manuals/notes.txt" });
    assert.equal(notes.results[0].kind, "txt");
    assert.equal(notes.results[0].page, undefined);
    assert.deepEqual(notes.results[0].read, { source: "library", path: "manuals/notes.txt", offset: 1 });
    const classic = await ownArviro.search({ source: "library", query: "telegraph keys", pathPrefix: "manuals/classic.txt" });
    assert.equal(classic.results[0].lines, "1-30");
    const read = await ownArviro.read({ source: "library", path: "manuals/classic.txt", offset: 29 });
    assert.deepEqual(read.text.split("\n").slice(2), ["lines: 29-30 of 30", "29: classic line 29 about telegraph keys", "30: classic line 30 about telegraph keys"]);
  });
});

test("a private source inside a public one is not searched or read through the public one", async () => {
  await withFixture((own) => {
    const diary = path.join(own.library, "diary");
    fs.mkdirSync(diary);
    fs.writeFileSync(path.join(diary, "january.md"), "# January\n\nA secret entry about the hidden treasure map in the attic.\n");
    return { config: normalizeConfig({
      dataDir: path.join(own.root, "data"),
      sources: { library: { path: own.library }, diary: { path: diary, private: true } },
      embedding: { provider: "none" },
      tools: { pdftotext: false, osmium: false, kiwixServe: false },
    }) };
  }, async ({ arviro: ownArviro }) => {
    const viaLibrary = await ownArviro.search({ source: "library", query: "treasure map attic" }, "public");
    assert.equal(viaLibrary.results.length, 0);
    await assert.rejects(ownArviro.read({ source: "library", path: "diary/january.md" }, "public"), /not part of this source/);
    const viaDiary = await ownArviro.search({ source: "diary", query: "treasure map attic" });
    assert.equal(viaDiary.results[0].read.path, "january.md");
    assert.match((await ownArviro.read(viaDiary.results[0].read)).text, /hidden treasure map/);
  });
});

test("with embeddings, a passage can match by meaning alone", async () => {
  const concepts = conceptEmbedder([["kitten", "feline"], ["bandage", "dressing"], ["unused"]]);
  await withFixture((own) => {
    fs.writeFileSync(path.join(own.library, "manuals/pets.md"), "# Pets\n\nA kitten needs warmth, milk and a quiet place to sleep at night.\n");
    return { config: fixtureConfig(own, { embedding: { provider: "ollama", model: "test-concepts", dimensions: 5 } }), embedder: concepts };
  }, async ({ arviro: ownArviro, config: ownConfig, summary }) => {
    assert.equal(summary.documents.notEmbedded, 0);
    const found = await ownArviro.search({ source: "library", query: "feline care" });
    assert.equal(found.results[0].read.path, "manuals/pets.md");
    assert.equal(found.warnings, undefined);
    // Without a literal or semantic match nothing is returned, rather than weak guesses.
    const none = await ownArviro.search({ source: "library", query: "quantum chromodynamics" });
    assert.equal(none.results.length, 0);
    // Another embedding size in the configuration rebuilds the index on the next run.
    const resized = { ...ownConfig, embedding: { ...ownConfig.embedding, dimensions: 6 } };
    const logged = [];
    const rebuilt = await buildIndex(resized, concepts, { log: (message) => logged.push(message) });
    assert.equal(rebuilt.documents.indexed, 8);
    assert.ok(logged.some((message) => /embedding size changed \(5 -> 6\)/.test(message)));
  });
});

test("a literal hit on a word that few documents have reaches the first results, whatever the embeddings say", async () => {
  // A short query lands far from the one note that holds its word (similarity 0.6) and close to everything else (1.0),
  // as embeddings of one or two words do: the meaning-only passages would fill the results.
  const misled = {
    enabled: true,
    model: "test-misled",
    async embed(inputs, prefix) {
      return inputs.map((input) => (prefix !== PREFIX.query && input.toLowerCase().includes("naaimachine") ? [0.6, 0.8, 0] : [1, 0, 0]));
    },
  };
  await withFixture((own) => {
    for (let index = 1; index <= 140; index += 1) {
      fs.writeFileSync(path.join(own.library, `manuals/software-${index}.md`), `# Software update ${index}\n\nInstall the update, restart the program and check the version number ${index}.\n`);
    }
    fs.writeFileSync(path.join(own.library, "manuals/naaimachine.md"), "# Naaimachine\n\nDe naaimachine staat in de kast. Rijg de draad in van boven naar beneden en zet de spoel erin.\n");
    // A word in the title of one document, and in the text of all the others.
    fs.writeFileSync(path.join(own.library, "manuals/version-history.md"), "# Version history\n\nWhat changed in each release of the program.\n");
    return { config: fixtureConfig(own, { embedding: { provider: "ollama", model: "test-misled", dimensions: 3 } }), embedder: misled };
  }, async ({ arviro: ownArviro }) => {
    for (const query of ["naaimachine", "naaimachine inrijgen", "hoe rijg ik de draad in de naaimachine"]) {
      const found = await ownArviro.search({ source: "library", query });
      assert.equal(found.results[0].read.path, "manuals/naaimachine.md", query);
    }
    // A word that many documents have gets no such place: the order is the fused one, with a passage of every kind.
    const common = await ownArviro.search({ source: "library", query: "update" });
    assert.ok(common.results.every((result) => result.read.path.startsWith("manuals/software-")), "the common word finds the documents that hold it");
    // A rare word that happens to be in the question takes one place, not the results: the passages for the rest of
    // the question are still there.
    const mixed = await ownArviro.search({ source: "library", query: "naaimachine software update version" });
    assert.equal(mixed.results[0].read.path, "manuals/naaimachine.md");
    assert.ok(mixed.results.filter((result) => result.read.path.startsWith("manuals/software-")).length >= mixed.results.length - 2);
    // A word that names one document but stands in the text of many is not rare: no place is set aside for it.
    const named = await ownArviro.search({ source: "library", query: "version" });
    assert.notEqual(named.results[0].read.path, "manuals/version-history.md");
    // The word counts as rare within the sources that are searched: another source's documents play no part.
    const elsewhere = await ownArviro.search({ source: "wiki", query: "naaimachine" });
    assert.ok(!elsewhere.results.some((result) => result.read.path.includes("naaimachine")));
    const publicOnly = await ownArviro.search({ source: "library", query: "naaimachine", scope: "public" });
    assert.equal(publicOnly.results[0].read.path, "manuals/naaimachine.md");
  });
});

test("a word in the title or file name of one document finds it, also when files that list documents hold the word too", async () => {
  const misled = {
    enabled: true,
    model: "test-misled",
    async embed(inputs, prefix) {
      return inputs.map((input) => (prefix !== PREFIX.query && input.toLowerCase().includes("naaimachine") ? [0.6, 0.8, 0] : [1, 0, 0]));
    },
  };
  await withFixture((own) => {
    for (let index = 1; index <= 140; index += 1) {
      fs.writeFileSync(path.join(own.library, `manuals/software-${index}.md`), `# Software update ${index}\n\nInstall the update, restart the program and check the version number ${index}.\n`);
    }
    fs.writeFileSync(path.join(own.library, "manuals/naaimachine.md"), "# Naaimachine\n\nDe naaimachine staat in de kast. Rijg de draad in van boven naar beneden en zet de spoel erin.\n");
    // Four documents hold the word: the note, a note that mentions it, the folder's list and the library's inventory.
    fs.writeFileSync(path.join(own.library, "manuals/kast.md"), "# Kast\n\nIn de kast staan de strijkplank en de naaimachine.\n");
    fs.writeFileSync(path.join(own.library, "manuals/README.md"), "# Manuals\n\n- naaimachine.md: de naaimachine\n- kast.md: wat er in de kast staat\n");
    fs.writeFileSync(path.join(own.library, "inventory.tsv"), "path\ttitle\nmanuals/naaimachine.md\tNaaimachine\nmanuals/kast.md\tKast\n");
    return { config: fixtureConfig(own, { embedding: { provider: "ollama", model: "test-misled", dimensions: 3 } }), embedder: misled };
  }, async ({ arviro: ownArviro }) => {
    for (const query of ["naaimachine", "naaimachine inrijgen", "hoe rijg ik de draad in de naaimachine"]) {
      const found = await ownArviro.search({ source: "library", query });
      assert.equal(found.results[0].read.path, "manuals/naaimachine.md", query);
    }
  });
});

test("a word that names a document adds no passage when that document is in the results already", async () => {
  // A brand name in the file names of two manuals and in the text of two other documents. The question is about
  // the oven's timer, and the two pages about the timer are found by meaning.
  const concepts = conceptEmbedder([["timer", "countdown"], ["unused"]]);
  await withFixture((own) => {
    for (let index = 1; index <= 140; index += 1) {
      fs.writeFileSync(path.join(own.library, `manuals/software-${index}.md`), `# Software update ${index}\n\nInstall the update, restart the program and check the version number ${index}.\n`);
    }
    const lines = (text) => Array.from({ length: 30 }, (_, index) => `${text} (${index + 1}).`).join("\n");
    fs.writeFileSync(path.join(own.library, "manuals/acme-oven.md"), [
      "# Oven",
      lines("Thank you for choosing Acme. Acme has built ovens for a long time and Acme stands behind them"),
      lines("Countdown, part one: turn the left dial to the minutes you need"),
      lines("Countdown, part two: the oven switches off when the minutes are over"),
    ].join("\n\n"));
    fs.writeFileSync(path.join(own.library, "manuals/acme-radio.md"), "# Radio\n\nTurn the dial to find a station.\n");
    fs.writeFileSync(path.join(own.library, "manuals/kitchen.md"), "# Kitchen\n\nThe oven and the radio in the kitchen are both from Acme.\n");
    fs.writeFileSync(path.join(own.library, "manuals/warranty.md"), "# Warranty\n\nAcme gives two years of warranty.\n");
    return { config: fixtureConfig(own, { embedding: { provider: "ollama", model: "test-concepts", dimensions: 4 } }), embedder: concepts };
  }, async ({ arviro: ownArviro }) => {
    const found = await ownArviro.search({ source: "library", query: "acme timer" });
    const oven = found.results.filter((result) => result.read.path === "manuals/acme-oven.md").map((result) => result.read.offset);
    // The oven manual is found without help, so the brand in its file name sets no place aside: the first result is
    // the page that matches both ways, not the page that repeats the brand, and the manual keeps its two passages.
    assert.equal(found.results[0].read.path, "manuals/acme-oven.md");
    assert.equal(found.results[0].read.offset, 28, JSON.stringify(found.results.map((result) => result.read)));
    assert.equal(oven.length, 2);
  });
});

test("a passage that cannot be embedded is still found by its words", async () => {
  const picky = {
    enabled: true,
    model: "test-picky",
    async embed(inputs) { return inputs.map((input) => (input.includes("Drinking water") ? null : [1, 0])); },
  };
  await withFixture((own) => ({ config: fixtureConfig(own, { embedding: { provider: "ollama", model: "test-picky", dimensions: 2 } }), embedder: picky }), async ({ arviro: ownArviro, summary }) => {
    assert.equal(summary.documents.notEmbedded, 1);
    const found = await ownArviro.search({ source: "library", query: "boil drinking water", pathPrefix: "manuals/water.txt" });
    assert.equal(found.results.length, 1);
  });
});

test("when the embedding service fails, search falls back to literal matches with a warning", async () => {
  const failing = { enabled: true, model: "none", async embed() { throw new Error("connect ECONNREFUSED /private/path"); } };
  const fallbackArviro = createArviro(config, { embedder: failing });
  try {
    const found = await fallbackArviro.search({ source: "library", query: "bandages gloves" });
    assert.equal(found.results[0].read.path, "manuals/first-aid.md");
    assert.deepEqual(found.warnings, ["Search by meaning is unavailable right now; only literal word matches were used."]);
  } finally {
    fallbackArviro.close();
  }
});

test("an index built with another embedding model is searched by words only, with a warning", async () => {
  let asked = 0;
  const other = { enabled: true, model: "another-model", async embed(inputs) { asked += 1; return inputs.map(() => [1, 0]); } };
  const staleArviro = createArviro(config, { embedder: other });
  try {
    const found = await staleArviro.search({ source: "library", query: "bandages gloves" });
    assert.equal(found.results[0].read.path, "manuals/first-aid.md");
    assert.match(found.warnings[0], /built with other embedding settings/);
    assert.equal(asked, 0);
  } finally {
    staleArviro.close();
  }
});

/** A manual of thirty pages as a PDF with a text copy: fuel is named on several pages, the tank's size on one. */
function writeCarManual(own) {
  const pages = Array.from({ length: 30 }, (_, index) => `Page ${index + 1}. Adjust the seat, the mirrors and the steering wheel before you drive. Section ${index + 1}.`);
  pages[0] = "Specifications. Capacities: engine oil 4 litres, coolant 6 litres. Fuel: unleaded petrol. Fuel consumption depends on the load.";
  pages[4] = "Instruments. The fuel gauge shows how much fuel is left; the fuel warning lamp comes on when little fuel is left.";
  pages[11] = "Refuelling. Switch off the engine before you fill up with fuel. Open the fuel flap on the right side.";
  pages[12] = "Warning: never smoke near fuel.\n\nFuel tank\n47 litres\n\nClose the cap until it clicks.";
  pages[19] = "Trailer. With a trailer the fuel consumption is higher. Check the tyre pressure.";
  pages[28] = "Index. Fuel tank, see refuelling, page 12. Fuses, page 21.";
  fs.mkdirSync(path.join(own.library, "guides/documents"), { recursive: true });
  fs.mkdirSync(path.join(own.library, "guides/text"), { recursive: true });
  fs.writeFileSync(path.join(own.library, "guides/documents/car-manual.pdf"), "%PDF-1.4 placeholder");
  fs.writeFileSync(path.join(own.library, "guides/text/car-manual.txt"), pages.join("\n\f"));
}

test("a search names the other places of a document that match, each ready to read", async () => {
  await withFixture((own) => {
    writeCarManual(own);
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro }) => {
    const manual = "guides/documents/car-manual.pdf";
    const found = await ownArviro.search({ source: "library", query: "fuel tank" });
    const shown = found.results.filter((hit) => hit.read.path === manual);
    assert.equal(shown.length, 2, "two passages of one document, as before");
    assert.equal(shown[1].also, undefined, "the other places stand with the first result of the document");
    const { also } = shown[0];
    assert.ok(also.length >= 3 && also.length <= 4, JSON.stringify(also));
    const pagesShown = shown.map((hit) => hit.read.offset);
    const pagesAlso = also.map((place) => place.read.offset);
    assert.equal(new Set([...pagesShown, ...pagesAlso]).size, pagesShown.length + pagesAlso.length, "every place is another page");
    for (const place of also) {
      assert.deepEqual(Object.keys(place), ["excerpt", "read"]);
      assert.deepEqual({ ...place.read, offset: 0 }, { source: "library", path: manual, offset: 0 });
      assert.match(place.excerpt, /fuel/i);
      assert.ok(place.excerpt.length <= 170 && !place.excerpt.includes("\n"), place.excerpt);
    }
    // All six pages that name fuel are within reach: shown, or named as another place.
    assert.ok([...pagesShown, ...pagesAlso].every((page) => [1, 5, 12, 13, 20, 29].includes(page)));
    assert.match(found.resultPolicy, /^These results are locations, not answers\..* `also` lists other places in the same document/);
    assert.match(found.resultPolicy, /`pathPrefix` set to the result's `read\.path`/);

    // A document that matches in one place has no other places, and the words about them stay away.
    const single = await ownArviro.search({ source: "library", query: "How long should I cool a burn?" });
    assert.ok(single.results.every((hit) => hit.also === undefined));
    assert.doesNotMatch(single.resultPolicy, /also/);
  });
});

test("a search inside one document shows as many of its passages as the limit allows", async () => {
  await withFixture((own) => {
    writeCarManual(own);
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro }) => {
    const manual = "guides/documents/car-manual.pdf";
    const inside = await ownArviro.search({ source: "library", query: "fuel", pathPrefix: manual, limit: 5 });
    assert.equal(inside.appliedPathPrefix, manual);
    assert.equal(inside.results.length, 5);
    assert.ok(inside.results.every((hit) => hit.read.path === manual));
    // The sixth page that names fuel is the other place.
    assert.equal(inside.results[0].also.length, 1);
    assert.deepEqual([...inside.results.map((hit) => hit.read.offset), inside.results[0].also[0].read.offset].sort((a, b) => a - b), [1, 5, 12, 13, 20, 29]);
    // With the words of the heading the page with the figure is among the results; the index page, which names
    // the subject and says nothing, can still come before it.
    const heading = await ownArviro.search({ source: "library", query: "fuel tank litres", pathPrefix: manual });
    assert.match(heading.results.find((hit) => hit.page === 13).excerpt, /47 litres/);
    // In a folder the limit per document stands.
    const folder = await ownArviro.search({ source: "library", query: "fuel", pathPrefix: "guides", limit: 5 });
    assert.equal(folder.results.filter((hit) => hit.read.path === manual).length, 2);
  });
});

test("the other places of a document stay inside the scope and outside what the caller left out", async () => {
  await withFixture((own) => {
    writeCarManual(own);
    // A private source inside the public one, with a long document of its own about the same subject.
    const inner = path.join(own.library, "private-notes");
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, "fuel-log.md"), Array.from({ length: 12 }, (_, index) => `## Entry ${index + 1}\n\nFuel tank filled, fuel receipt ${index + 1} kept in the private folder.\n\n${"More notes on the trip. ".repeat(60)}\n`).join("\n"));
    return { config: fixtureConfig(own, { sources: { library: { path: own.library, description: "Test library" }, notes: { path: inner, description: "Private notes", private: true } } }) };
  }, async ({ arviro: ownArviro }) => {
    const open = await ownArviro.search({ source: "library", query: "fuel tank", limit: 10 }, "public");
    const places = open.results.flatMap((hit) => [hit, ...(hit.also || [])]);
    assert.ok(places.length > 2);
    assert.ok(places.every((place) => place.read.source === "library" && !place.read.path.startsWith("private-notes")), JSON.stringify(places.map((place) => place.read)));
    assert.ok(places.every((place) => !/private folder/.test(place.excerpt)));
    await assert.rejects(ownArviro.search({ source: "notes", query: "fuel tank" }, "public"), UserInputError);
    // In the full scope the private document has other places of its own.
    const all = await ownArviro.search({ source: "notes", query: "fuel tank receipt" });
    assert.ok(all.results[0].also.length >= 1);
    assert.ok(all.results[0].also.every((place) => place.read.source === "notes" && place.read.path === "fuel-log.md"));
  });
});

test("the places measure says where the passage with the answer comes, in the source and inside its document", async () => {
  await withFixture((own) => {
    writeCarManual(own);
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro }) => {
    const manual = "guides/documents/car-manual.pdf";
    const tank = { source: "library", path: manual, page: 13 };
    const questions = [
      // The page with the figure: further down with the question's words than with the heading's.
      { question: "fuel consumption with a trailer on the motorway", words: ["fuel tank litres", "zzzz qqqq"], places: [tank] },
      // A line of a text document.
      { question: "How long should I cool a burn?", places: [{ source: "library", path: "manuals/first-aid.md", line: 9 }] },
      // A page that is not in the document beside one that is: the best place counts. And a question without a place.
      { question: "fuel", places: [{ source: "library", path: manual, page: 999 }] },
      { question: "refuelling", places: [{ source: "library", path: manual, page: 999 }, { source: "library", path: manual, page: 12 }] },
      { question: "no place" },
    ];
    const rows = await measurePlaces(ownArviro, questions);
    assert.deepEqual(rows.map((row) => row.number), [1, 2, 3, 4]);
    const [deep, burn, missing, either] = rows;
    const [asked, heading, nonsense] = deep.wordings;
    assert.equal(asked.shown, null);
    assert.ok(asked.document.rank > 2, JSON.stringify(asked));
    assert.ok(heading.document.rank < asked.document.rank && (heading.shown || heading.also), JSON.stringify(heading));
    // Without embeddings only the words find it: a place among the candidates of that half, none in the other.
    assert.ok(heading.document.words >= 1 && heading.document.words <= heading.document.wordsOf);
    assert.equal(heading.document.meaning, null);
    assert.equal(heading.document.meaningOf, 0);
    assert.equal(heading.document.passages, 30);
    assert.ok(heading.document.chars > 20 && heading.document.chars < 200);
    assert.ok(heading.source.rank >= heading.document.rank, "other documents can come before it in the source");
    assert.deepEqual([nonsense.shown, nonsense.also, nonsense.source.rank, nonsense.document.rank, nonsense.document.wordsOf], [null, false, null, null, 0]);
    assert.deepEqual([burn.wordings[0].shown, burn.wordings[0].source.rank, burn.wordings[0].document.rank, burn.wordings[0].document.words], [1, 1, 1, 1]);
    assert.equal(missing.wordings[0].document.rank, null);
    assert.deepEqual(either.wordings[0].place, { source: "library", path: manual, page: 12 });
    assert.ok(either.wordings[0].shown >= 1);
    // Nothing of a document's text is in the result, and the same index gives the same numbers.
    assert.doesNotMatch(JSON.stringify(rows), /47 litres|lukewarm|Switch off the engine/);
    assert.deepEqual(await measurePlaces(ownArviro, questions), rows);

    // The searches of saved answers, asked again: which of them showed the place.
    const saved = [
      { question: "fuel consumption with a trailer on the motorway", model: "m", file: "run.jsonl", run: 2, factsFound: 1, factsTotal: 2, searches: [{ source: "library", query: "fuel consumption trailer" }, { source: "library", query: "fuel tank litres", pathPrefix: manual }, { source: "wiki", query: "fuel" }] },
      { question: "How long should I cool a burn?", model: "m", factsFound: 1, factsTotal: 1, searches: [{ source: "library", query: "cool a burn" }] },
      { question: "fuel", model: "m", factsFound: 2, factsTotal: 2, searches: [] },
      { question: "a question that is not in the list", searches: [{ source: "library", query: "fuel" }] },
      { question: "no place", searches: [{ source: "library", query: "fuel" }] },
    ];
    const replayed = await replayPlaces(ownArviro, questions, saved, { measured: rows });
    assert.deepEqual(replayed.map((entry) => [entry.number, entry.searches, entry.inside, entry.errors]), [[1, 3, 1, 0], [2, 1, 0, 0], [3, 0, 0, 0]]);
    // The search inside the manual showed the page; the search of the other source could not.
    assert.ok(replayed[0].shown >= 1 && replayed[0].shown + replayed[0].also <= 2, JSON.stringify(replayed[0]));
    assert.deepEqual([replayed[1].shown, replayed[1].also, replayed[2].shown, replayed[2].also], [1, 0, 0, 0]);
    assert.deepEqual([replayed[0].file, replayed[0].run, replayed[0].right, replayed[1].right, replayed[2].right], ["run.jsonl", 2, false, true, true]);
    // On the screen one line per question; a second answer to a question joins its line.
    assert.match(formatReplay([...replayed, replayed[1]]), /^ {2}1\. {2}1 answer, 3 searches \(1 inside a document, 1 empty\): the place among the results in 1, among the results or the other places in 1 {2}fuel consumption.*\n {2}2\. {2}2 answers, 2 searches \(0 inside a document, 0 empty\): the place among the results in 2, among the results or the other places in 2 {2}How long.*\n {2}3\. {2}1 answer, 0 searches/);

    const summary = summarizePlaces(rows, replayed);
    assert.equal(summary.questions, 4);
    assert.deepEqual([summary.question.screen, summary.question.notFound, summary.question.noMeaning, summary.anyWording.notFound], [2, 1, 4, 1]);
    assert.ok(summary.anyWording.screenOrAlso >= 3 && summary.anyWording.documentFirst10 === 3);
    // The search of the other source found nothing: an empty result, where the model has to decide what to do next.
    assert.deepEqual(replayed.map((entry) => entry.empty), [1, 0, 0]);
    assert.deepEqual(summary.replay, { answers: 3, shown: 2, shownOrAlso: 2, never: 1, searches: 4, emptySearches: 1, answersWithEmpty: 1, scored: 3,
      // Shown and wrong is the model's miss; not shown and right did not need the place.
      byResults: { shownRight: 1, shownWrong: 1, notShownRight: 1, notShownWrong: 0 }, byResultsOrAlso: { shownRight: 1, shownWrong: 1, notShownRight: 1, notShownWrong: 0 } });
    assert.match(formatPlaces(burn), /^ {2}2\. {2}screen 1 +source 1\*? \(words 1\/\d+, meaning -\/0\) +document 1\*? of \d+ \(words 1\/\d+, meaning -\/0, \d+ chars\) +How long should I cool a burn\?$/);
    assert.match(formatPlaces(deep), /\n {6}screen (?:\d|\+ \(other place\)) +source \d+\*? .* document \d\*? of 30 .*other words: fuel tank litres\n {6}screen - +source - \(words -\/0, meaning -\/0\) +document - of 30 /);
    assert.match(formatPlacesSummary(summary), /^4 questions with a place\n +first screen +or other place +doc first 5 +doc first 10 +not found +no words +no meaning\nthe question's words +2 /);
    assert.match(formatPlacesSummary(summary), /\nreplayed: 3 saved answers with 4 searches; the place was among the results of a search in 2, among the results or the other places in 2, in neither in 1\n {2}\(the searches are asked of the index and the program as they are now: answers saved by a version without other places were not shown them\)\n {2}1 of the searches come back empty, in 1 of the answers\n {2}of the 3 answers with facts \("right" is all its facts\):\n {2}by the results +shown and right +1 +shown and wrong +1 +not shown and right +1 +not shown and wrong +0\n {2}by the results or other places +shown and right +1 /);
    // A passage that was promoted for a rare word is marked, and the passage of the document is named.
    assert.equal(typeof heading.document.passage, "number");
    assert.equal(typeof heading.document.promoted, "boolean");

    // The public scope does not measure a private source.
    const hidden = await measurePlaces(ownArviro, [{ question: "notes", places: [{ source: "wiki", path: "people.md", line: 1 }] }], { scope: "public" });
    assert.match(hidden[0].wordings[0].error, /source/i);
    assert.equal(hidden[0].wordings[0].shown, null);
    assert.equal((await replayPlaces(ownArviro, [{ question: "notes", places: [{ source: "wiki", path: "people.md", line: 1 }] }], [{ question: "notes", searches: [{ source: "wiki", query: "people" }] }], { scope: "public" }))[0].errors, 1);
  });
});

test("inside one document a word that most of its passages hold tells no pages apart", async () => {
  await withFixture((own) => {
    // A manual with the name of the device in the header of every page and often in the text; one page holds the answer.
    const pages = Array.from({ length: 100 }, (_, index) => `PowerCell battery manual, page ${index + 1}\n\nCharge the battery before use. Keep the battery dry. A battery that is warm must cool down. Store the battery at room temperature and check the battery every month.`);
    pages[63] = "PowerCell battery manual, page 64\n\nSpecifications. The internal resistance is 12 milliohm at room temperature.";
    fs.mkdirSync(path.join(own.library, "guides/documents"), { recursive: true });
    fs.mkdirSync(path.join(own.library, "guides/text"), { recursive: true });
    fs.writeFileSync(path.join(own.library, "guides/documents/powercell.pdf"), "%PDF-1.4 placeholder");
    fs.writeFileSync(path.join(own.library, "guides/text/powercell.txt"), pages.join("\n\f"));
    // The rest of the library: the device's word is rare in it, the other word of the question is not.
    for (let index = 1; index <= 300; index += 1) {
      fs.writeFileSync(path.join(own.library, `manuals/note-${index}.md`), `# Note ${index}\n\n${index % 2 ? "An internal memo about the planning of the week" : "A memo about the planning of the week"}, number ${index}, with the usual remarks.\n`);
    }
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro }) => {
    const manual = "guides/documents/powercell.pdf";
    const inside = await ownArviro.search({ source: "library", query: "battery internal", pathPrefix: manual });
    assert.equal(inside.results[0].page, 64, JSON.stringify(inside.results.map((hit) => hit.page)));
    assert.match(inside.results[0].excerpt, /12 milliohm/);
    // A word the document does not hold beside the common one: nothing tells, so the whole query searches (as measured on
    // the owner's library, a Dutch word beside the device's name emptied the search by words).
    const foreign = await ownArviro.search({ source: "library", query: "battery weerstand", pathPrefix: manual, limit: 10 }, "all", { deep: true });
    assert.equal(foreign.results.length, 10);
    assert.ok(foreign.results.every((hit) => hit.ranks.words != null), "the search by words still finds the pages");
    // The word alone still searches: when no other word is left, it is the query.
    const alone = await ownArviro.search({ source: "library", query: "battery", pathPrefix: manual });
    assert.equal(alone.results.length, 5);
    // Inside one document nothing is promoted for a "rare" word: every word of the query is one there.
    const deep = await ownArviro.search({ source: "library", query: "battery internal resistance", pathPrefix: manual, limit: 50 }, "all", { deep: true });
    assert.ok(deep.results.length >= 1 && deep.results.every((hit) => hit.ranks.promoted === false));
    assert.equal(deep.results[0].page, 64);
    // In the whole source the manual's other places are ranked as a search inside it would: the page is the first of them, or shown.
    const wide = await ownArviro.search({ source: "library", query: "PowerCell battery internal" });
    const shown = wide.results.filter((hit) => hit.read.path === manual);
    assert.ok(shown.length >= 1);
    assert.ok(shown.some((hit) => hit.page === 64) || shown[0].also?.[0].read.offset === 64, JSON.stringify(shown.map((hit) => [hit.page, hit.also?.map((place) => place.read.offset)])));
  });
});

test("a value written as one word is found by its unit, and the other way round", async () => {
  await withFixture((own) => {
    fs.writeFileSync(path.join(own.library, "manuals/powerbank.md"), "# Powerbank\n\nThe powerbank holds 2000mAh and charges with 18W.\n");
    fs.writeFileSync(path.join(own.library, "manuals/lantern.md"), "# Lantern\n\nThe lantern has a cell of 5200 mAh that lasts twelve hours.\n");
    return { config: fixtureConfig(own) };
  }, async ({ arviro: ownArviro, config: ownConfig, embedder: ownEmbedder }) => {
    const paths = async (query) => (await ownArviro.search({ source: "library", query })).results.map((hit) => hit.read.path);
    // The unit alone finds the page that writes the value as one word, and the page that writes it apart.
    assert.deepEqual((await paths("mAh")).sort(), ["manuals/lantern.md", "manuals/powerbank.md"]);
    // The value as one word finds the page that writes it apart, by its number and its unit.
    assert.equal((await paths("5200mAh"))[0], "manuals/lantern.md");
    assert.equal((await paths("2000mAh"))[0], "manuals/powerbank.md");
    // What a result shows is the passage as it is, without the words added for the index.
    const shown = (await ownArviro.search({ source: "library", query: "mAh powerbank" })).results.find((hit) => hit.read.path === "manuals/powerbank.md").excerpt;
    assert.equal(shown, "# Powerbank\n\nThe powerbank holds 2000mAh and charges with 18W.");

    // An index from before this: its full-text rows hold the passages alone. The next build writes them again,
    // without reading or embedding a document anew.
    const db = new DatabaseSync(ownConfig.indexPath);
    db.exec("DELETE FROM chunks_fts");
    const insert = db.prepare("INSERT INTO chunks_fts(rowid,content,title,source_path) VALUES(?,?,?,?)");
    for (const row of db.prepare("SELECT c.id, c.content, s.title, s.corpus, s.path FROM chunks c JOIN sources s ON s.id=c.source_id").all()) insert.run(row.id, row.content, row.title, `${row.corpus}/${row.path}`);
    db.prepare("DELETE FROM meta WHERE key='fulltext'").run();
    db.close();
    assert.deepEqual(await paths("mAh"), ["manuals/lantern.md"], "the old rows know the unit only where it stands apart");
    const lines = [];
    const again = await buildIndex(ownConfig, ownEmbedder, { log: (line) => lines.push(line) });
    assert.equal(again.documents.indexed, 0);
    assert.ok(lines.some((line) => /full-text index holds more of each passage now/.test(line)), lines.join("\n"));
    assert.deepEqual((await paths("mAh")).sort(), ["manuals/lantern.md", "manuals/powerbank.md"]);
    const third = [];
    await buildIndex(ownConfig, ownEmbedder, { log: (line) => third.push(line) });
    assert.ok(!third.some((line) => /full-text index/.test(line)), "written again once");
  });
});

test("search.passageChars: smaller passages, and another size cuts every document anew", async () => {
  await withFixture((own) => {
    writeCarManual(own);
    fs.writeFileSync(path.join(own.library, "manuals/long.md"), `# Long\n\n${Array.from({ length: 60 }, (_, index) => `Line ${index + 1} of the long document says something about subject ${index + 1}.`).join("\n")}\n`);
    return { config: fixtureConfig(own) };
  }, async ({ fixture: own, config: ownConfig, embedder: ownEmbedder, summary }) => {
    const count = (indexPath) => { const db = new DatabaseSync(indexPath); const n = db.prepare("SELECT count(*) AS n FROM chunks").get().n; db.close(); return Number(n); };
    const before = count(ownConfig.indexPath);
    const small = fixtureConfig(own, { search: { passageChars: 400 } });
    const rebuilt = await buildIndex(small, ownEmbedder);
    assert.equal(rebuilt.documents.indexed, summary.documents.indexed, "every document is cut anew");
    assert.equal(rebuilt.documents.unchanged, 0);
    assert.ok(count(small.indexPath) > before, `${count(small.indexPath)} passages after ${before}`);
    const db = new DatabaseSync(small.indexPath);
    assert.ok(Number(db.prepare("SELECT max(length(content)) AS n FROM chunks").get().n) < 700);
    db.close();
    assert.equal((await buildIndex(small, ownEmbedder)).documents.indexed, 0, "the same size again changes nothing");
    assert.equal((await buildIndex(ownConfig, ownEmbedder)).documents.indexed, summary.documents.indexed, "and the old size cuts them anew again");
    assert.equal(count(ownConfig.indexPath), before);
  });
  assert.equal(fixtureConfig(fixture).search.passageChars, 1500);
  for (const wrong of [100, 5000, 700.5, "700"]) assert.throws(() => fixtureConfig(fixture, { search: { passageChars: wrong } }), /search\.passageChars must be a whole number from 300 to 4000/);
});
