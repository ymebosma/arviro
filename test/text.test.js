import assert from "node:assert/strict";
import test from "node:test";
import {
  chunksFromLines, chunksFromPages, createRepeatWatch, decodeEntities, elementText, extractEntityLookup, ftsQuery, htmlToText, levenshtein,
  guessLanguage, normalizePathPrefix, numberedLines, properNamePhrases, properNames, searchableText, squeezeSpaces, stripTags, titleFromText, tokensFor, UserInputError, withoutRepeat,
} from "../src/text.js";
import { addNumbers, figuresWithoutSource } from "../src/figures.js";
import { cleanImage } from "../src/images.js";
import { parseMarkdown } from "../src/ui/markdown.js";
import { speakableParts } from "../src/ui/speech.js";

/** Run `work` and fail when it takes longer than a second: guards against patterns that backtrack. */
function fast(label, work) {
  const started = Date.now();
  work();
  assert.ok(Date.now() - started < 1000, `${label} took ${Date.now() - started} ms`);
}

test("tokensFor drops stopwords and diacritics", () => {
  assert.deepEqual(tokensFor("Hoe maak ik drinkwater veilig tijdens een stroomuitval?"), ["drinkwater", "tijdens", "stroomuitval"]);
  assert.deepEqual(tokensFor("What is the café in Zürich?"), ["cafe", "zurich"]);
});

test("ftsQuery builds a prefix OR-query, survives quotes, and is null without usable words", () => {
  assert.equal(ftsQuery("burn wounds"), '"burn"* OR "wounds"*');
  assert.equal(ftsQuery('say "hi"'), '"say"* OR "hi"*');
  assert.equal(ftsQuery("de het een"), null);
});

test("chunksFromPages keeps page numbers for text with form feeds", () => {
  const chunks = chunksFromPages(`${"first page line that is long enough to keep\n".repeat(3)}\f${"second page line that is long enough to keep\n".repeat(3)}`);
  assert.deepEqual(chunks.map((chunk) => chunk.page), [1, 2]);
});

test("chunksFromLines overlaps long texts by a few lines and adds no tail passages", () => {
  const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1} ${"x".repeat(100)}`);
  const chunks = chunksFromLines(lines.join("\n"), 1500, 3);
  assert.deepEqual(chunks.map((chunk) => [chunk.lineStart, chunk.lineEnd]), [[1, 14], [12, 25], [23, 36], [34, 40]]);
  assert.equal(chunksFromLines("a line that is long enough to become a passage on its own\r\nsecond line\r\n")[0].lineEnd, 3);
});

test("squeezeSpaces removes layout padding but keeps lines", () => {
  assert.equal(squeezeSpaces("Title          12   \n\n  indented\tok\t\t\tend \n"), "Title  12\n\n  indented\tok  end\n");
  fast("a very long run of spaces", () => squeezeSpaces(`${" ".repeat(2_000_000)}x`));
});

test("htmlToText removes markup, decodes entities once and starts a line per block", () => {
  assert.equal(htmlToText("<p>Fish &amp; chips &lt;3</p><script>alert(1)</script>").trim(), "Fish & chips <3");
  assert.equal(htmlToText("&amp;lt;").trim(), "&lt;");
  assert.deepEqual(htmlToText("<h1>Title</h1><p>One</p><ul><li>a</li><li>b <b>bold</b></li></ul>").split("\n").filter(Boolean), ["Title", "One", "a", "b bold"]);
  assert.equal(stripTags("<div>one</div>\n<div> two </div>"), "one two");
});

test("htmlToText drops script and style blocks, also unclosed ones, but not similar tag names", () => {
  assert.equal(htmlToText("before<SCRIPT type='x'>var a = '<p>';</SCRIPT>after").replace(/\s+/g, " ").trim(), "before after");
  assert.equal(htmlToText("keep<style>p { color: red }").trim(), "keep");
  assert.equal(htmlToText("<scripture>verse</scripture>").trim(), "verse");
  assert.equal(elementText("<html><head><TITLE lang='nl'>De titel</TITLE></head></html>", "title"), "De titel");
  assert.equal(elementText("<p>no title</p>", "title"), null);
});

test("decodeEntities leaves impossible character codes alone", () => {
  assert.equal(decodeEntities("&#65;&#x42;&#99999999;&#xD800;"), "AB&#99999999;&#xD800;");
});

test("searchableText adds the unit of a value written as one word; tokensFor gives its number and unit", () => {
  assert.equal(searchableText("Capacity 2000mAh at 3.7V; 12V, 1.5kg and 250ml. E10 fuel, 5W30 oil, an A4 sheet, model X200mAh."), "Capacity 2000mAh at 3.7V; 12V, 1.5kg and 250ml. E10 fuel, 5W30 oil, an A4 sheet, model X200mAh.\nmah kg ml".replace("mah", "mAh"));
  assert.equal(searchableText("No values here, only 2000 mAh written apart."), "No values here, only 2000 mAh written apart.");
  assert.equal(searchableText("2000mAh 2000mAh 500mAh"), "2000mAh 2000mAh 500mAh\nmAh");
  assert.equal(searchableText(""), "");
  assert.deepEqual(tokensFor("accu 2000mAh"), ["accu", "2000mah", "2000", "mah"]);
  assert.deepEqual(tokensFor("12V lamp E10 5W30"), ["12v", "12", "lamp", "e10", "5w30"]);
  fast("one very long number", () => searchableText("1".repeat(300_000)));
  fast("very many values", () => searchableText("2000mAh 12ab ".repeat(100_000)));
  fast("a long word of digits and letters", () => searchableText(`1${"a1".repeat(150_000)}`));
});

test("hostile documents are processed in linear time", () => {
  // The figures of an answer and the numbers of what a lookup showed (src/figures.js).
  fast("very many numbers", () => figuresWithoutSource("12 a 3,5 ".repeat(100_000), addNumbers("7 ".repeat(100_000), new Set())));
  fast("one very long number", () => figuresWithoutSource(`${"1".repeat(300_000)} ${"1 234".repeat(60_000)}${"1.".repeat(100_000)}`, new Set()));
  fast("very many page numbers", () => figuresWithoutSource("p. 12, 22 and 31 – 45 litres; ".repeat(60_000), new Set()));
  // A model that repeats itself, watched while it streams (src/chat.js).
  fast("a long answer that almost repeats", () => { const watch = createRepeatWatch(); for (let index = 0; index < 20_000; index += 1) watch.push(`${"ab".repeat(28)}c `); });
  fast("a long table rule", () => assert.equal(createRepeatWatch().push(`|${"---|".repeat(100_000)}`), null));
  // A table in an answer (src/ui/markdown.js): very many rows, and a rule of very many dashes and bars.
  fast("a very long table", () => parseMarkdown(`| a | b |\n|---|---|\n${"| 1 | 2 \\| x |\n".repeat(100_000)}`));
  fast("a very long table rule", () => parseMarkdown(`| a |\n|${"-|".repeat(200_000)}:${" ".repeat(100_000)}x`));
  // An answer read aloud (src/ui/speech.js): its text without paths and links.
  fast("a long answer read aloud", () => speakableParts(`${"word (a/b.md) https://x.y/z ".repeat(50_000)}\n\n${")".repeat(200_000)}x ${"(".repeat(200_000)}`));
  // A photo, checked before it goes to Ollama (src/images.js).
  fast("a photo that is almost base64", () => assert.throws(() => cleanImage(`${"A".repeat(6_000_000)}!AAA`)));
  fast("a long line of list marks", () => figuresWithoutSource(`${"- ".repeat(150_000)}12. x`, new Set()));
  fast("many unclosed tags", () => htmlToText("<".repeat(300_000)));
  fast("many unclosed block tags", () => htmlToText("<p ".repeat(200_000)));
  fast("many unclosed scripts", () => htmlToText("<script>".repeat(100_000)));
  fast("many blank lines", () => titleFromText("a.md", "\n".repeat(300_000)));
  fast("a long line of spaces", () => titleFromText("a.md", `${" ".repeat(300_000)}x`));
  fast("many ampersands", () => decodeEntities("&#".repeat(300_000)));
});

test("titleFromText prefers the first heading", () => {
  assert.equal(titleFromText("a/b/first-aid_guide.md", "intro\n# First aid\n"), "First aid");
  assert.equal(titleFromText("a/b/first-aid_guide.md", "no heading"), "first aid guide");
});

test("extractEntityLookup recognises who-is questions and bare names", () => {
  assert.equal(extractEntityLookup("Ken je Gregor Kobel?"), "Gregor Kobel");
  assert.equal(extractEntityLookup("Who is Ada Lovelace?"), "Ada Lovelace");
  assert.equal(extractEntityLookup("Gregor Kobel"), "Gregor Kobel");
  assert.equal(extractEntityLookup("Hoe zuiver ik water?"), null);
});

test("proper names are found, also with letters outside ASCII", () => {
  assert.deepEqual(properNamePhrases("Hoe goed is Gregor Kobel bij Borussia Dortmund Twee?"), ["Borussia Dortmund Twee", "Gregor Kobel"]);
  assert.deepEqual(properNamePhrases("Reis door Österreich Ungarn"), ["Österreich Ungarn"]);
  assert.deepEqual(properNames("Waar ligt België ten opzichte van Çanakkale?"), ["Waar", "België", "Çanakkale"]);
});

test("levenshtein ignores case and accents", () => {
  assert.equal(levenshtein("Gregor Kobelx", "gregor kobel"), 1);
  assert.equal(levenshtein("Zürich", "zurich"), 0);
});

test("numberedLines stops at the line and character limits and marks a cut line", () => {
  const lines = ["one", "two", "x".repeat(1700), "four"];
  const all = numberedLines(lines, 1, 10, 10_000);
  assert.equal(all.rows[2], `3: ${"x".repeat(1600)} [line cut, 100 more characters]`);
  assert.deepEqual([all.first, all.last, all.next], [1, 4, null]);
  const two = numberedLines(lines, 1, 2, 10_000);
  assert.deepEqual([two.rows.length, two.last, two.next], [2, 2, 3]);
  const tight = numberedLines(lines, 1, 10, 8);
  assert.deepEqual([tight.rows, tight.next], [["1: one"], 2]);
});

test("normalizePathPrefix accepts folders and rejects traversal", () => {
  assert.equal(normalizePathPrefix("/manuals/first aid/"), "manuals/first aid");
  assert.equal(normalizePathPrefix(""), "");
  assert.throws(() => normalizePathPrefix("../etc"), UserInputError);
  assert.throws(() => normalizePathPrefix("a\\b"), UserInputError);
  assert.throws(() => normalizePathPrefix("a\nb"), UserInputError);
  // The path of one document, with the characters a file name can have.
  assert.equal(normalizePathPrefix("manuals/Car, 2nd edition [EN] #3.pdf"), "manuals/Car, 2nd edition [EN] #3.pdf");
});

test("guessLanguage tells Dutch from English by function words, and stays quiet otherwise", () => {
  assert.equal(guessLanguage("wat zijn de tekenen van uitdroging bij kinderen"), "nl");
  assert.equal(guessLanguage("what are the signs of dehydration in children"), "en");
  assert.equal(guessLanguage("Gouda"), null);
  assert.equal(guessLanguage("eerste hulp bij uitdroging"), null);
  const started = Date.now();
  guessLanguage("de the ".repeat(200_000));
  assert.ok(Date.now() - started < 1000);
});

test("a model that keeps writing the same short piece is noticed while it streams; rules, dotted lines and code are not", () => {
  const stream = (text) => {
    const watch = createRepeatWatch();
    let shown = "";
    for (const character of text) {
      shown += character;
      const unit = watch.push(character);
      if (unit) return { unit, shown, kept: withoutRepeat(shown, unit) };
    }
    return null;
  };
  assert.deepEqual(stream(`Boil the water first. ${"水".repeat(100)}`), { unit: "水", shown: `Boil the water first. ${"水".repeat(30)}`, kept: "Boil the water first." });
  assert.equal(stream(`Rinse it. ${"and the ".repeat(40)}`).kept, "Rinse it.");
  assert.equal(stream(`Boil it. ${"abc".repeat(40)}`).kept, "Boil it.");
  // Not yet thirty times, or a piece longer than twenty characters: an answer may repeat itself that much.
  assert.equal(stream(`A ${"ha".repeat(29)}`), null);
  assert.equal(stream("one long line of words that comes back; ".repeat(40)), null);
  // A table rule, a dotted line, a row of marks, and anything inside a code block.
  assert.equal(stream(`| a | b |\n|${"---|".repeat(50)}\n${"-".repeat(200)}\n${". ".repeat(100)}\n${"=".repeat(100)}`), null);
  assert.equal(stream(`\`\`\`\n${"0, ".repeat(100)}\n\`\`\``), null);
  // Streamed in parts that go on past the point where the repetition is found: the text is cut there first.
  for (const [lead, size] of ["Boil the water first. ", "Boil the water first.  "].flatMap((lead) => [1, 2, 3, 4, 5, 7, 16, 64].map((size) => [lead, size]))) {
    const text = `${lead}${"水a".repeat(60)}`;
    const watch = createRepeatWatch();
    let shown = "";
    for (let at = 0; at < text.length; at += size) {
      const part = text.slice(at, at + size);
      shown += part;
      const unit = watch.push(part);
      if (unit) { shown = withoutRepeat(shown.slice(0, shown.length - watch.after), unit); break; }
    }
    assert.equal(shown, "Boil the water first.", `parts of ${size} after ${JSON.stringify(lead)}`);
  }
  // After the code block, a repetition counts again.
  assert.equal(stream(`\`\`\`\nx = 1\n\`\`\`\n${"no ".repeat(40)}`).unit.trim(), "no");
});
