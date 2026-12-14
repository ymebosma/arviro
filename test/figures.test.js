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
