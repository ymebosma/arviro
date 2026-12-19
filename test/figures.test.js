import assert from "node:assert/strict";
import test from "node:test";
import { createLedger } from "../src/citations.js";
import { addNumbers, figuresWithoutSource } from "../src/figures.js";

test("a figure that no lookup showed is named once, as it is written", () => {
  const known = addNumbers("Tank capacity 45.0 l (11.9 US gal). Kerb weight 1 248 kg. Tyre pressure 2,3 bar. Service after 15,000 km.", new Set());
  // The same numbers in another spelling are the same numbers.
  assert.deepEqual(figuresWithoutSource("The tank holds 45 litres (11,9 gallons); the car weighs 1.248 kg, the tyres take 2.3 bar and the service is due at 15 000 km.", known), []);
  assert.deepEqual(figuresWithoutSource("The tank holds 55 l, or 50 litres for the diesel. Again: 55 l. The tyres take 240 kPa.", known), ["55 l", "50 litres", "240 kPa"]);
  assert.deepEqual(figuresWithoutSource("Drive at most 80 km/h, at 90° to the kerb, with 12V and 50 %.", known), ["80 km/h", "90°", "12V", "50 %"]);
  // A rounded number is not the number the lookup showed.
  assert.deepEqual(figuresWithoutSource("It weighs about 1250 kg.", known), ["1250 kg"]);
});

test("a decimal with zeros behind it is the same number, a group of thousands is not", () => {
  const known = addNumbers("819 / 2 = 409.5; 0.25 = 1.5", new Set());
  assert.deepEqual(figuresWithoutSource("Each gets 409,50 litres, or 409.500 ml, or 0,250 l, or 1,50 l.", known), ["409.500 ml", "0,250 l"]);
  // Either way round: the lookup wrote the zero, the answer leaves it out.
  assert.deepEqual(figuresWithoutSource("It is 2,3 bar and 12.5 l.", addNumbers("2.30 bar, 12,50 l", new Set())), []);
  // "1,250" can be twelve hundred and fifty: not the 125 or the 1.25 of a lookup.
  assert.deepEqual(figuresWithoutSource("It holds 1,250 litres.", addNumbers("125 l; 1.25 l", new Set())), ["1,250 litres"]);
});

test("what is no figure is left alone: single digits, list numbers and numbers inside names, paths and links", () => {
  const none = new Set();
  assert.deepEqual(figuresWithoutSource("Take 3 steps and wait 5 minutes.", none), []);
  assert.deepEqual(figuresWithoutSource("10. Open the flap\n11) Turn the cap\n- 12. Close it\n", none), []);
  assert.deepEqual(figuresWithoutSource("Use 5W-30 oil and an M10 bolt, see manuals/car-2021.pdf and https://example.org/page/4521 (ISO-9001).", none), []);
  // A number that opens a line without the mark of a list item is a figure.
  assert.deepEqual(figuresWithoutSource("10 minutes is enough.\n15-20 minutes is better.", none), ["10 minutes", "15", "20 minutes"]);
  assert.deepEqual(figuresWithoutSource("", none), []);
  assert.deepEqual(figuresWithoutSource(null, none), []);
});

test("a page or line number in a citation is a place, not a figure", () => {
  const none = new Set();
  assert.deepEqual(figuresWithoutSource("See the manual, pp. 242-243, and p. 40-41 (also pages 12, 14 and 20; blz. 17 t/m 19).", none), []);
  assert.deepEqual(figuresWithoutSource("Bron: handboek, pagina 112 en 113, regels 10 tot 19; Seite 44 bis 46.", none), []);
  assert.deepEqual(figuresWithoutSource("Source: guide.md, lines 10 and 19", none), []);
  // The pointer ends with the sentence, the bracket or another word: what follows is a figure again.
  assert.deepEqual(figuresWithoutSource("The tank holds 47 litres (p. 212). Fill it within 15 minutes.", none), ["47 litres", "15 minutes"]);
  assert.deepEqual(figuresWithoutSource("See page 212. 15 minutes is enough; page 30 says 25 bar.", none), ["15 minutes", "25 bar"]);
  assert.deepEqual(figuresWithoutSource("On page 12 the limit is 80 km/h.", none), ["80 km/h"]);
  assert.deepEqual(figuresWithoutSource("pp. 20-21\n45 litres", none), ["45 litres"]);
  assert.deepEqual(figuresWithoutSource("Zie pagina 2-19/2-20 en p. 13 EN / p. 49 NL, blz. 518 e.v. en pagina 85 van hetzelfde document.", none), []);
  assert.deepEqual(figuresWithoutSource("Siehe S. 44 bis 46 und S. 50.", none), []);
  // A page word after a hyphen or at the end of a compound: the page of the file beside the printed page.
  for (const cited of ["Zie PDF-pagina 496.", "Zie pdf-pagina 99 voor meer.", "Zie PDF-p. 244.", "Zie boekpagina's 51–52.", "Zie document-pagina 196.", "Zie pagina 30 / PDF-pagina 30.", "Siehe Buchseite 12.",
    "Zie PDF pagina 496.", "Zie (pagina 44).", "Zie *pagina 44*.", "Zie p.44 en p.45.", "Zie blz.44."]) assert.deepEqual(figuresWithoutSource(cited, none), [], cited);
  // A word that ends like a word for a line is no pointer.
  assert.deepEqual(figuresWithoutSource("The deadline 45 days away; vuistregel 50 %.", none), ["45 days", "50 %"]);
  // Nor is a page of a website, or a letter after a hyphen without the full stop of an abbreviation.
  assert.deepEqual(figuresWithoutSource("De homepage 2026 is nieuw. De Webseite 12 Euro.", none), ["2026 is", "12 Euro"]);
  assert.deepEqual(figuresWithoutSource("Type-p 230 V. De e-p 45 liter. Koop een 4-pg 16 mm wartel.", none), ["230 V", "45 liter", "16 mm"]);
  assert.deepEqual(figuresWithoutSource("De warmtepomp 12 kW is genoeg. Open de app 45 keer. Een T-stop 28 mm.", none), ["12 kW", "45 keer", "28 mm"]);
});

test("a figure beside a page number stays a figure", () => {
  const none = new Set();
  // The s of a possessive is no page.
  assert.deepEqual(figuresWithoutSource("FEMA's 3,8 liter is lager.", none), ["3,8 liter"]);
  assert.deepEqual(figuresWithoutSource("The car's 175 Nm is right.", none), ["175 Nm"]);
  assert.deepEqual(figuresWithoutSource("De auto's 45 liter tank.", none), ["45 liter"]);
  assert.deepEqual(figuresWithoutSource("It takes 30 s 45 times.", none), ["30 s", "45 times"]);
  // After the page number: a colon, a bracket, a comma or a dash, and then the value.
  assert.deepEqual(figuresWithoutSource("De tank is groot (blz. 44: 45 liter).", none), ["45 liter"]);
  assert.deepEqual(figuresWithoutSource("Volgens p. 84 (55 W) is dat genoeg.", none), ["55 W"]);
  assert.deepEqual(figuresWithoutSource("Zie pagina 12, 2000 mAh is de capaciteit.", none), ["2000 mAh"]);
  assert.deepEqual(figuresWithoutSource("Bron: handboek, p. 44 – 45 liter benzine.", none), ["45 liter"]);
  assert.deepEqual(figuresWithoutSource('Zie regels 33–34 ("123 bij 49 meter").', none), ["123 bij", "49 meter"]);
  assert.deepEqual(figuresWithoutSource("Pagina: 12 geeft 50 %.", none), ["50 %"]);
  // Pages after a comma or a dash with a space stay pages when no word of their own follows.
  assert.deepEqual(figuresWithoutSource("Zie pagina's 12, 14 en 20 van de handleiding, en p. 40 – 41.", none), []);
  assert.deepEqual(figuresWithoutSource("Zie pagina 12 of 13 voor de 4000 mg.", none), ["4000 mg"]);
  assert.deepEqual(figuresWithoutSource("Het is 45 liter (p. 44).", none), ["45 liter"]);
});

test("several sets count: what the lookups showed and what was said in the conversation; a long list is cut", () => {
  const shown = addNumbers("page 212", new Set());
  const said = addNumbers("My car is from 2019.", new Set());
  assert.deepEqual(figuresWithoutSource("For a 2019 car see page 212; the tank is 47 l.", [shown, said]), ["47 l"]);
  const many = Array.from({ length: 30 }, (_, index) => `${100 + index} km`).join(", ");
  assert.equal(figuresWithoutSource(many, [shown, said]).length, 8);
});

test("the ledger keeps the numbers of every tool result", () => {
  const ledger = createLedger();
  ledger.record("search_library", { source: "library", query: "tank" }, JSON.stringify({ results: [{ title: "Manual", page: 14, excerpt: "Tank capacity 45 l.", read: { source: "library", path: "manual.pdf", offset: 14 } }] }));
  ledger.record("read_document", { source: "library", path: "manual.pdf", offset: 14 }, "page 14\nThe reserve is 6.5 l.");
  assert.deepEqual(figuresWithoutSource("The tank holds 45 l with a reserve of 6,5 l (page 14), enough for 700 km.", ledger.numbers), ["700 km"]);
});
