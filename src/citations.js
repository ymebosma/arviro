// The source check of the Chat tab: what did the tools show the model, and does the answer name anything else?
// A ledger records every search result and every document read; checkCitations compares the paths and the items
// of a closing "Sources:" line with it. The aim is to point out a source that was never seen, without warning
// about a real source written in the model's own words: a false warning under a right answer costs more trust
// than a missed one. Everything works on splits and string comparisons, so it is linear in the length of the answer.
import { addNumbers } from "./figures.js";
import { normalizeComparable, STOPWORDS } from "./text.js";

const TOOL_SEARCH = "search_library";
const TOOL_READ = "read_document";
// A sources item longer than this is a sentence about the sources, not a source.
const PROSE_WORDS = 25;
// A path with "..." in it: at most this many parts, and an end long enough to tell a file by ("2021.pdf").
const MAX_PATH_PARTS = 4;
const MIN_PATH_END = 5;
// A quotation of this many words, or one that ends as a sentence, is a line from a document, not a title.
const QUOTED_SENTENCE_WORDS = 8;
// What a path in an answer can end in when it is a file: document, data, picture and archive types.
const FILE_EXTENSIONS = new Set([
  "pdf", "md", "txt", "html", "htm", "csv", "tsv", "json", "xml", "yaml", "yml", "log", "rtf", "doc", "docx", "odt", "epub",
  "xls", "xlsx", "ods", "ppt", "pptx", "odp", "jpg", "jpeg", "png", "gif", "svg", "webp", "mp3", "mp4", "zip", "7z", "3gp", "zim",
]);
// "ibid., p. 260": the source of the item before it.
const SAME_SOURCE = new Set(["ibid", "ibidem", "idem"]);
// A verb early in an item of this many words makes it a sentence about the sources, not a source.
const PROSE_VERBS = new Set([
  "is", "are", "was", "were", "has", "have", "contains", "confirms", "states", "says", "mentions", "describes", "gives", "shows",
  "zijn", "waren", "heeft", "hebben", "staat", "staan", "bevat", "bevatten", "bevestigt", "noemt", "beschrijft", "geeft", "toont", "ontbreekt", "ontbreken",
  "ist", "sind", "hat", "haben", "steht", "stehen", "enthalt",
]);
// An item that names a web page by its site has at most this many words of content.
const SITE_ITEM_WORDS = 4;
const PROSE_VERB_WORDS = 5;
const PROSE_VERB_WITHIN = 8;
// What a read or a search result showed holds the title the document prints (on its first page, in a page
// header), which can differ from its file name. This much text per result is kept, as rows of three words.
const SHOWN_CHARS = 30_000;
const MAX_SHOWN_PHRASES = 200_000;

/** `text` without the characters of `set` at its start and its end; plain loops, so linear on any input. */
function strip(text, set, { start = true, end = true } = {}) {
  let from = 0;
  let to = text.length;
  if (start) while (from < to && set.includes(text[from])) from += 1;
  if (end) while (to > from && set.includes(text[to - 1])) to -= 1;
  return text.slice(from, to);
}

const normalPath = (value) => {
  let text = strip(strip(String(value || "").trim(), "/", { end: false }), ".:/", { start: false });
  try { text = decodeURIComponent(text); } catch {}
  return text.toLowerCase();
};

/**
 * What the tools showed the model: documents it read and search results it saw, each { source, path, title }.
 * Built from the tool calls and results of a conversation, so earlier turns count too.
 */
export function createLedger() {
  const read = new Map();
  const seen = new Map();
  // Per document read: the page numbers and line ranges the reads showed, to check "page 78-79" against.
  const shown = new Map();
  const key = (item) => `${item.source}\u0000${normalPath(item.path)}`;
  const showed = (text) => {
    const row = normalizeComparable(String(text).slice(0, SHOWN_CHARS)).split(" ");
    for (let at = 0; at + 2 < row.length && ledger.phrases.size < MAX_SHOWN_PHRASES; at += 1) ledger.phrases.add(`${row[at]} ${row[at + 1]} ${row[at + 2]}`);
  };
  const ledger = {
    read,
    seen,
    shown,
    sources: new Set(),
    // Sources whose results are places on a map: they have no documents to cite.
    mapSources: new Set(),
    // Every three words in a row of what reads and search results showed, where a document prints its own title.
    phrases: new Set(),
    // Every number the tools showed, to compare the figures of an answer with (src/figures.js).
    numbers: new Set(),
    /** Record one tool call and its result text. */
    record(name, args = {}, text = "") {
      addNumbers(text, ledger.numbers);
      if (args.source) ledger.sources.add(String(args.source));
      const refused = String(text).startsWith(`${name} could not do this`) || String(text).startsWith(`${name} failed`);
      if (name === TOOL_READ && args.source && args.path && !refused) {
        const item = { source: String(args.source), path: String(args.path), title: seen.get(key(args))?.title || null };
        if (!read.has(key(item))) read.set(key(item), item);
        // A link that leads on to another page (a redirect in a book): the result names the page it shows, and that
        // is the one an answer cites.
        const head = String(text).slice(0, 2000).split("\n", 4);
        const shownPath = head.find((line) => line.startsWith("path: "))?.slice(6).trim();
        if (shownPath && shownPath !== item.path) {
          const title = head.find((line) => line.startsWith("title: "))?.slice(7).trim() || null;
          const led = { source: item.source, path: shownPath, title };
          if (!read.has(key(led))) read.set(key(led), led);
        }
        if (!shown.has(key(item))) shown.set(key(item), { pages: new Set(), ranges: [] });
        const positions = shown.get(key(item));
        showed(text);
        for (const line of String(text).split("\n", 400)) {
          if (line.startsWith("page ")) {
            const page = Number(line.slice(5));
            if (Number.isInteger(page)) positions.pages.add(page);
          } else if (line.startsWith("lines: ")) {
            const [first, last] = line.slice(7).split(" ")[0].split("-").map(Number);
            if (Number.isInteger(first) && Number.isInteger(last)) positions.ranges.push([first, last]);
          }
        }
      }
      // A document that is too large to open is still there, and the tool said so.
      if (name === TOOL_READ && args.source && args.path && refused && String(text).includes("too large")) {
        const item = { source: String(args.source), path: String(args.path), title: null };
        if (!seen.has(key(item))) seen.set(key(item), item);
      }
      if (name === TOOL_SEARCH) {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        for (const result of parsed?.results || []) {
          showed(result?.excerpt || result?.snippet || "");
          const where = result?.read;
          if (where?.source && where?.path) {
            const item = { source: String(where.source), path: String(where.path), title: result.title ? String(result.title) : null };
            if (!seen.has(key(item))) seen.set(key(item), item);
          } else if (result?.name) {
            // A map result has no document; its name is what an answer cites.
            const item = { source: String(parsed.source || args.source || "maps"), path: "", title: String(result.name) };
            seen.set(`${item.source}\u0000name:${item.title.toLowerCase()}`, item);
            ledger.mapSources.add(item.source);
          }
        }
      }
    },
    /** Every known document: what was read first, then what was only seen. */
    all: () => [...read.values(), ...ledger.onlySeen()],
    /** What search results showed and no read opened. */
    onlySeen: () => [...seen.values()].filter((item) => !read.has(key(item))),
    /** Whether a read showed this page ("page") or this line ("line"), of any document. */
    showed(number, kind) {
      for (const positions of shown.values()) {
        if (kind === "page" ? positions.pages.has(number) : positions.ranges.some(([first, last]) => number >= first && number <= last)) return true;
      }
      return false;
    },
  };
  return ledger;
}

/** Fill a ledger from the tool calls and results already in a conversation. */
export function ledgerFromHistory(history) {
  const ledger = createLedger();
  let pending = [];
  for (const message of history) {
    if (message.role === "assistant") pending = [...(message.tool_calls || [])];
    else if (message.role === "tool" && pending.length) {
      const call = pending.shift()?.function || {};
      ledger.record(call.name, call.arguments && typeof call.arguments === "object" ? call.arguments : {}, message.content);
    }
  }
  return ledger;
}

// The line that opens the sources: the word as a label ("Sources:", "**Bron:**", "Bronnen - ...") or as a heading
// of its own ("## Sources"). A sentence that begins with the word ("Sources state the following:") is not one.
const SOURCES_LINE = /^[\s*_#>-]*(?:sources?|bronnen|bron|quellen|quelle)\b[\s*_]*(?::|\s[-–—]\s|$)/i;
const QUOTE_MARKS = "\"“„'‘«";
const NONE_ITEM = /^(?:none|geen|keine|aucune?|-)\b/i;
const PIECE_SPLIT = /[\s`"'<>,;]+/;
// One character at which PIECE_SPLIT cuts.
const PIECE_CUT = /[\s`"'<>,;]/;
// How an item begins that is a remark about the sources, not a source: a note, a quotation, a cross-reference.
const REMARKS = [
  "note", "nb", "n b", "let op", "opmerking", "toelichting", "hinweis", "remarque",
  "see also", "see further", "zie ook", "zie verder", "siehe auch", "voir aussi",
  "it says", "it states", "er staat", "hier staat", "daar staat", "quote", "citaat", "zitat",
];

/** A word of an answer without the punctuation around it; brackets stay when they belong to it ("Mercury_(planet)"). */
function trimPiece(raw) {
  const piece = strip(strip(raw, "([*_", { end: false }), ".:!?*_", { start: false });
  const balance = { ")": 0, "]": 0 };
  for (const character of piece) {
    if (character === "(") balance[")"] -= 1;
    else if (character === ")") balance[")"] += 1;
    else if (character === "[") balance["]"] -= 1;
    else if (character === "]") balance["]"] += 1;
  }
  let end = piece.length;
  for (;;) {
    while (end > 0 && ".:!?*_".includes(piece[end - 1])) end -= 1;
    const last = piece[end - 1];
    if ((last === ")" || last === "]") && balance[last] > 0) { balance[last] -= 1; end -= 1; }
    else break;
  }
  return piece.slice(0, end);
}

// Words that say where something is in a document, or what kind of thing it is, not which document it is.
const LINE_WORDS = new Set(["line", "lines", "regel", "regels", "zeile", "zeilen"]);
const SECTION_WORDS = new Set([
  "hoofdstuk", "chapter", "sectie", "section", "paragraaf", "kapitel", "abschnitt",
  "tabel", "table", "tabelle", "figuur", "figure", "fig", "afbeelding", "abbildung", "bijlage", "appendix", "annex", "anhang",
]);
const POINTER_WORDS = new Set(["pagina", "paginas", "page", "pages", "p", "pp", "blz", "s", "seite", "seiten", ...LINE_WORDS]);
const POINTER_JOINERS = new Set(["en", "and", "tot", "to", "t", "m", "und", "bis", "et", "a"]);
const GENERIC_WORDS = new Set([
  "pdf", "artikel", "artikelen", "article", "articles", "entry", "lemma", "sectie", "section", "hoofdstuk", "chapter", "kapitel",
  "document", "documenten", "documents", "bron", "bronnen", "source", "sources", "quelle", "versie", "edition", "editie",
  "nederlandstalig", "nederlandstalige", "nederlands", "nederlandse", "dutch", "engelstalig", "engelstalige", "engels", "engelse", "english",
  "duits", "duitse", "duitstalig", "german", "deutsch", "deutsche", "frans", "franse", "french", "francais", "francaise",
  "offline", "lokaal", "lokale", "local", "category", "categorie", "region", "regio", "kiwix",
  "library", "bibliotheek", "bibliothek", "bibliotheque",
  // A source that was named before: "the guide above".
  "above", "hierboven", "bovenstaand", "bovenstaande", "oben", "obige", "obigen",
]);

/**
 * A word in the form names are compared in, so that a model's spelling of a title matches the file name:
 * letters and digits apart ("2025plus" is "2025" and "plus"), numbers without leading zeros ("01" is "1"),
 * and a plural like its singular ("manuals", "handleidingen"). One pass over the word.
 */
function nameParts(word) {
  const parts = [];
  let start = 0;
  const isDigit = (character) => character >= "0" && character <= "9";
  for (let index = 1; index <= word.length; index += 1) {
    if (index < word.length && isDigit(word[index]) === isDigit(word[start])) continue;
    let part = word.slice(start, index);
    if (isDigit(part[0])) {
      let zeros = 0;
      while (zeros < part.length - 1 && part[zeros] === "0") zeros += 1;
      part = part.slice(zeros);
    } else if (part.length >= 6 && part.endsWith("en")) part = part.slice(0, -2);
    else if (part.length >= 4 && part.endsWith("s") && !part.endsWith("ss")) part = part.slice(0, -1);
    parts.push(part);
    start = index;
  }
  return parts;
}

/** The words of a title or file name that say what it is: lowercase, without accents, punctuation and stopwords. */
function contentWords(text) {
  return new Set(normalizeComparable(text).split(" ").filter((word) => word && !STOPWORDS.has(word) && !POINTER_WORDS.has(word) && !GENERIC_WORDS.has(word)).flatMap(nameParts));
}

/** What a web page's site is called: the words of its host without "www" and the ending ("shop.example.org": shop, example). */
function siteName(link) {
  const text = String(link || "");
  if (!text.startsWith("http://") && !text.startsWith("https://")) return new Set();
  const host = text.split("/", 3)[2] || "";
  const labels = host.split(":")[0].split(".").filter((label) => label && label !== "www");
  return contentWords(labels.slice(0, Math.max(1, labels.length - 1)).join(" "));
}

/** The parts of a text between quotation marks or emphasis ("Gouda", “Making bread”, 'Water', *Bread*). One pass, so linear. */
function quotedParts(text) {
  const closers = { "\"": "\"", "“": "”", "„": "”", "'": "'", "‘": "’", "«": "»", "*": "*" };
  const parts = [];
  let open = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (open === null && closers[character]) { open = closers[character]; start = index + 1; }
    else if (open !== null && character === open) { parts.push(text.slice(start, index)); open = null; }
  }
  return parts;
}

/** The text without what is between brackets: "Pagina 6-7 (Principles of gasification)" becomes "Pagina 6-7 ". */
function withoutBrackets(text) {
  let depth = 0;
  let kept = "";
  for (const character of text) {
    if (character === "(" || character === "[") depth += 1;
    else if ((character === ")" || character === "]") && depth > 0) depth -= 1;
    else if (!depth) kept += character;
  }
  return kept;
}

/**
 * Whether an item only points into a document ("Werking: Pagina 6-7 (Principles of solid fuel gasification)",
 * "regel 12"): a page or line reference and nothing that names a document, besides a short label and brackets.
 */
function isPointer(item) {
  const words = normalizeComparable(withoutBrackets(item)).split(" ").filter(Boolean);
  if (!words.some((word) => POINTER_WORDS.has(word))) return false;
  const colon = item.indexOf(":");
  const label = colon > 0 && colon < 40 ? contentWords(item.slice(0, colon)) : new Set();
  return [...contentWords(withoutBrackets(item))].every((word) => /^\d+$/.test(word) || label.has(word));
}

/** Whether an item is a page or line reference, a colon, and then nothing but a quotation. */
function pointerWithQuote(item) {
  const colon = item.indexOf(":");
  if (colon <= 0 || colon > 40) return false;
  const rest = strip(item.slice(colon + 1), "*_ \t", { end: false });
  return isPointer(item.slice(0, colon)) && QUOTE_MARKS.includes(rest[0]);
}

/** Whether a text is a section reference and nothing else: "Hoofdstuk 3.2.2", "Chapter 4", "section 2.1". */
function isSectionPointer(text) {
  const words = normalizeComparable(text).split(" ");
  const number = (word) => /^\d{1,4}$/.test(word);
  // Also with its kind as a label in front: "Section: Chapter 3.2.2".
  return SECTION_WORDS.has(words[0]) && words.some(number) && words.every((word) => SECTION_WORDS.has(word) || number(word));
}

/** Whether an item is a sentence in quotation marks, with at most a short pointer behind it: "The flame burns blue." (p. 3) */
function isQuotedSentence(item) {
  const closer = { "\"": "\"", "“": "”", "„": "”", "«": "»" }[item[0]];
  if (!closer) return false;
  let end = item.indexOf(closer, 1);
  // „De vlam brandt blauw." closes with a plain mark as often as with the curly one.
  if (end < 0 && closer !== "\"") end = item.indexOf("\"", 1);
  if (end < 0) return false;
  const quoted = item.slice(1, end).trim();
  const words = normalizeComparable(quoted).split(" ").length;
  const rest = normalizeComparable(item.slice(end + 1)).split(" ").filter(Boolean).length;
  return rest <= 3 && (words >= QUOTED_SENTENCE_WORDS || (words >= 3 && ".!?".includes(quoted.at(-1))));
}

/** The pages and lines an item points to: the numbers right after "page", "p.", "regel" and the like, as { number, kind }. */
function pointerNumbers(item) {
  const numbers = [];
  let kind = null;
  for (const word of normalizeComparable(item).split(" ")) {
    if (POINTER_WORDS.has(word)) kind = LINE_WORDS.has(word) ? "line" : "page";
    else if (kind && /^\d{1,6}$/.test(word)) numbers.push({ number: Number(word), kind });
    else if (!(kind && POINTER_JOINERS.has(word))) kind = null;
  }
  return numbers;
}

/**
 * What an item may be called by: the whole of it, and its beginning up to the first bracket, comma, colon or dash,
 * since models put details after the name ("Boiler manual (PDF), page 78-79, section ...").
 */
function heads(item) {
  const found = [item];
  for (const mark of ["(", ",", ":", " - ", " – ", " — "]) {
    const at = item.indexOf(mark);
    if (at > 0) found.push(item.slice(0, at));
  }
  return found;
}

/**
 * Whether a sources item names a known document by its words: (nearly) all words of its title or file name are in
 * the item ("WHO Technical Note 05: Emergency treatment of drinking-water (pages 1-2)" for the file
 * who-technical-note-05-emergency-treatment-drinking-water.pdf), or the item is a shortened title of two words or more.
 */
function namesByWords(itemWords, knownNames, sourceWords, pageNumbers) {
  if (!itemWords.size) return false;
  // A number is part of the name ("Technical Note 05"), unless it is a page or line the item points to.
  const extra = (word) => sourceWords.has(word) || (/^\d+$/.test(word) && pageNumbers.has(Number(word)));
  return knownNames.some((names) => {
    let shared = 0;
    for (const word of names) if (itemWords.has(word)) shared += 1;
    if (names.size && shared >= Math.max(1, Math.ceil(names.size * 0.8))) {
      // A title of one or two words fits inside many made-up ones ("Water" in "Water purification handbook"):
      // then the item may add nothing but source names and page numbers.
      if (names.size > 2) return true;
      return [...itemWords].every((word) => names.has(word) || extra(word));
    }
    // A shortened title: two or more of its words, and nothing else but source names and page numbers.
    const meaningful = [...itemWords].filter((word) => !extra(word));
    return meaningful.length >= 2 && meaningful.every((word) => names.has(word));
  });
}

// The words that end an offer to the reader, in English, Dutch, German and French: "I can pick those out if you like",
// "die kan ik er zo uitlichten als je wil".
const OFFER_ENDINGS = [
  "if you like", "if you want", "if you wish", "if you d like", "if you would like", "if needed", "just let me know", "let me know",
  "als je wil", "als je wilt", "als u wilt", "als jullie willen", "als je dat wil", "als je dat wilt", "als u dat wilt", "indien gewenst", "laat maar weten", "laat het maar weten", "laat het weten",
  "zeg het maar", "zoek ik het voor je op", "zoek ik dat voor je op",
  "wenn du willst", "wenn du mochtest", "wenn sie mochten", "wenn sie wollen", "falls gewunscht", "sag bescheid", "sag einfach bescheid",
  "si vous voulez", "si tu veux", "si vous le souhaitez", "si tu le souhaites", "si besoin", "dites le moi", "dis le moi",
].map((ending) => normalizeComparable(ending));

/** Whether a sentence is an offer to the reader: it ends with words such as "if you like". */
function isOffer(sentence) {
  const plain = normalizeComparable(sentence);
  return OFFER_ENDINGS.some((ending) => plain === ending || plain.endsWith(` ${ending}`));
}

/**
 * The references in an answer that no tool showed the model: paths that were never in a search result or read,
 * and items of a closing "Sources:" line that name no known document, title or source.
 * @param {string} answer
 * @param {object} ledger   from createLedger
 * @param {{ sources?: { id: string, description?: string }[] }} [options]  the sources of the library, so that a source
 *   named by its description ("Dutch Wikipedia", "OpenStreetMap") is recognised
 */
export function checkCitations(answer, ledger, { sources = [] } = {}) {
  // A Markdown link "[text](target)" is its text and its target.
  const text = String(answer || "").replaceAll("](", " ");
  const known = ledger.all();
  const paths = known.filter((item) => item.path).map((item) => normalPath(item.path));
  const titles = known.map((item) => String(item.title || "").toLowerCase()).filter((title) => title.length >= 3).map((title) => ({ title, long: contentWords(title).size > 2 }));
  // The words of each title and each file name, for an item that cites a document in its own words.
  const knownNames = known.flatMap((item) => {
    const segments = String(item.path || "").split("/");
    // A folder with a name of its own is what the documents in it are called together: a book in chapter files.
    const folders = segments.slice(0, -1).map((segment) => contentWords(segment)).filter((names) => names.size >= 2);
    return [contentWords(item.title || ""), contentWords(segments.at(-1).replace(/\.[a-z0-9]{1,5}$/i, "")), ...folders];
  }).filter((names) => names.size);
  // A web page is also named by its site: "the Example Shop guide".
  const sites = known.map((item) => siteName(item.path)).filter((names) => names.size);
  const sourceIds = new Set([...ledger.sources, ...known.map((item) => item.source)].map((id) => id.toLowerCase()));
  // What a searched source is called: its id and the words of its description.
  const described = sources.filter((source) => sourceIds.has(String(source.id).toLowerCase()));
  const sourceWords = new Set([...sourceIds, ...described.map((source) => source.description || "")].flatMap((name) => [...contentWords(name), ...normalizeComparable(name).split(" ")]));
  const mapWords = new Set([...ledger.mapSources].flatMap((id) => normalizeComparable(id).split(" ")).concat(ledger.mapSources.size ? ["openstreetmap", "osm"] : []));
  // A link with a quotation mark, an apostrophe or a comma in it ('…/Guide/…+bij+"L-vormige"+batterijen/117505',
  // "…/Paris,_Texas") is cut there when the answer is split into pieces. The part before the cut is known when
  // the whole link stands in the answer.
  const cutLinks = new Map();
  for (const full of paths) {
    const at = full.search(PIECE_CUT);
    if (at < 0) continue;
    const begin = normalPath(trimPiece(full.slice(0, at)));
    if (begin) cutLinks.set(begin, [...(cutLinks.get(begin) || []), full]);
  }
  const lowered = cutLinks.size ? text.toLowerCase() : "";
  const written = new Map();
  const inAnswer = (full) => {
    if (!written.has(full)) written.set(full, lowered.includes(full));
    return written.get(full);
  };
  const knownPath = (piece) => {
    let wanted = normalPath(piece);
    // ".../documents/manual.pdf": the model left the beginning out.
    for (const lead of [".../", "…/", "../", "./"]) while (wanted.startsWith(lead)) wanted = wanted.slice(lead.length);
    if (!wanted) return false;
    if (paths.some((candidate) => candidate === wanted || candidate.endsWith(`/${wanted}`) || wanted.endsWith(`/${candidate}`))) return true;
    if (cutLinks.get(wanted)?.some(inAnswer)) return true;
    // "manuals/.../stove-manual.pdf", "manuals/kitchen/...2021.pdf": the model left the middle out. The parts
    // have to stand in a known path in that order, with its beginning and a recognisable end.
    const mark = wanted.includes("...") ? "..." : wanted.includes("…") ? "…" : null;
    if (!mark) return false;
    const parts = wanted.split(mark, MAX_PATH_PARTS + 1);
    if (parts.length > MAX_PATH_PARTS || parts.at(-1).length < MIN_PATH_END) return false;
    return paths.some((candidate) => {
      if (!candidate.startsWith(parts[0]) || !candidate.endsWith(parts.at(-1))) return false;
      let from = parts[0].length;
      for (const part of parts.slice(1)) {
        const at = candidate.indexOf(part, from);
        if (at < 0) return false;
        from = at + part.length;
      }
      return true;
    });
  };
  /** A path the tools showed: of a known document, with or without the source id in front, or written out in a text they showed. */
  const shownPath = (piece) => {
    const withoutSource = [...sourceIds].some((id) => piece.toLowerCase().startsWith(`${id}/`)) ? piece.slice(piece.indexOf("/") + 1) : piece;
    if (knownPath(piece) || knownPath(withoutSource)) return true;
    // A folder's list or an index file that names the document: the path stands word for word in what was shown.
    const row = normalizeComparable(piece).split(" ");
    if (row.length < 3) return false;
    for (let at = 0; at + 2 < row.length; at += 1) if (!ledger.phrases.has(`${row[at]} ${row[at + 1]} ${row[at + 2]}`)) return false;
    return true;
  };
  // A set, so that an answer with very many made-up items stays linear.
  const unverified = new Set();
  const flag = (value) => unverified.add(value);

  // Paths and links: a piece with a slash that looks like a document path or an encyclopedia link.
  for (const raw of text.split(PIECE_SPLIT)) {
    const piece = trimPiece(raw);
    if (!piece.includes("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(piece)) continue;
    // A file has an extension of a kind of file: "3G/3.75G" and "Agency/Site.gov" are not documents.
    const dot = piece.lastIndexOf(".");
    const looksLikeDocument = (dot > piece.lastIndexOf("/") && FILE_EXTENSIONS.has(piece.slice(dot + 1).toLowerCase())) || piece.startsWith("/kiwix/") || piece.startsWith("kiwix/");
    if (!looksLikeDocument) continue;
    if (!shownPath(piece)) flag(piece);
  }

  // The closing sources line, item by item.
  const lines = text.split("\n");
  const index = lines.findLastIndex((line) => SOURCES_LINE.test(line));
  if (index < 0) return [...unverified];
  const head = lines[index].replace(SOURCES_LINE, "");
  const bullets = [];
  for (const line of lines.slice(index + 1)) {
    const bullet = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (bullet) bullets.push(bullet[1].trim());
    else if (line.trim()) break;
  }
  const titleNamed = (candidate, pageNumbers) => {
    const lower = candidate.trim().toLowerCase();
    const words = contentWords(candidate);
    // Literally: the same title, a longer title inside it, or it inside a title. Short titles go by their words.
    return titles.some(({ title, long }) => lower === title || (long && lower.includes(title)) || (words.size >= 2 && title.includes(lower)))
      || namesByWords(words, knownNames, sourceWords, pageNumbers);
  };
  // The title a document prints, which a read or a search result showed: three words of content or more, word for word.
  const printedTitle = (candidate) => {
    const row = normalizeComparable(candidate).split(" ");
    if (row.length < 3 || contentWords(candidate).size < 3) return false;
    for (let at = 0; at + 2 < row.length; at += 1) if (!ledger.phrases.has(`${row[at]} ${row[at + 1]} ${row[at + 2]}`)) return false;
    return true;
  };
  const clean = (value) => strip(strip(value, "*_ \t(", { end: false }), "*_. \t", { start: false });
  /** What an item of the sources block is: "named" (a source the tools showed), "remark" (no source at all) or "unknown". */
  const judge = (given) => {
    // A question to the reader that closes the line ("... Shall I look that recipe up too?") is not a source, and
    // neither is an offer ("I can pick those out if you like."): what stands before it is judged, and a question or
    // an offer alone is a remark. Each sentence is walked over once, so linear.
    let end = given.length;
    while (end > 0) {
      let last = end;
      while (last > 0 && ".! \t".includes(given[last - 1])) last -= 1;
      if (!last) { end = 0; break; }
      let at = last - 2;
      while (at > 0 && !(given[at] === " " && ".!?".includes(given[at - 1]))) at -= 1;
      at = Math.max(at, 0);
      const question = given[end - 1] === "?";
      if (!question && !isOffer(given.slice(at, last))) break;
      end = at;
    }
    if (!end) return "remark";
    const item = end < given.length ? clean(given.slice(0, end)) : given;
    if (!item) return "remark";
    if (NONE_ITEM.test(item)) return "remark";
    // A label that introduces something ("Recommendation per person per day:") names no source.
    if (item.endsWith(":")) return "remark";
    // A sentence in quotation marks is a line quoted from a document, perhaps in translation, not a title.
    if (isQuotedSentence(item)) return "remark";
    // The end of a remark in brackets that held a semicolon: "... (192.168.1.1; this is the default)".
    let open = 0;
    for (const character of item) open += character === "(" ? 1 : character === ")" ? -1 : 0;
    if (open < 0) return "remark";
    const pieces = item.split(PIECE_SPLIT).map(trimPiece);
    // A path in the item was judged above: known, or already pointed out.
    if (pieces.some((piece) => piece.includes("/") && shownPath(piece))) return "named";
    if (pieces.some((piece) => unverified.has(piece))) return "remark";
    const plain = normalizeComparable(item);
    const words = plain.split(" ");
    // Not a source at all: a note, a quotation, a cross-reference, a whole sentence, or a sentence that says
    // something about the sources ("the above is a translation", "the opening hours are not in it").
    if (REMARKS.some((remark) => plain === remark || plain.startsWith(`${remark} `)) || words.length > PROSE_WORDS) return "remark";
    if (words.some((word) => SAME_SOURCE.has(word))) return "remark";
    // What stands in brackets is a remark about a source, not what the item is.
    const outside = normalizeComparable(withoutBrackets(item)).split(" ");
    if (outside.length >= PROSE_VERB_WORDS && outside.slice(0, PROSE_VERB_WITHIN).some((word) => PROSE_VERBS.has(word))) return "remark";
    const itemWords = contentWords(item);
    const numbers = pointerNumbers(item);
    const pageNumbers = new Set(numbers.map((pointer) => pointer.number));
    const named = heads(item).some((candidate) => titleNamed(candidate, pageNumbers) || printedTitle(candidate))
      // A title in quotation marks or in italics, whatever is around it: Wikipedia (Nederlandstalig), artikel "Gouda".
      || quotedParts(item.replaceAll("**", "*")).map((part) => contentWords(part)).some((quoted) => quoted.size && knownNames.some((names) => names.size === quoted.size && [...quoted].every((word) => names.has(word))))
      // A page, line or section of a document that was read, written as an item of its own, or as a label with a
      // quotation from that page behind it: **Page 23:** "Open the address in a browser.", "Hoofdstuk 3.2 – Setup".
      || (ledger.read.size > 0 && (isPointer(item) || pointerWithQuote(item) || heads(item).some(isSectionPointer)))
      // Pages or lines that a read did show: the document, under another name (a translated title).
      || (numbers.length > 0 && numbers.every((pointer) => ledger.showed(pointer.number, pointer.kind)))
      // The site of a web page that was read or found, with a word or two about it: "Example-shop guide".
      || (itemWords.size <= SITE_ITEM_WORDS && sites.some((names) => [...names].every((word) => itemWords.has(word))))
      // A map source: there is no document, the model says what it searched for.
      || words.some((word) => mapWords.has(word))
      // Only the source itself, by its id or its description: "Dutch Wikipedia", "library (offline)".
      || (words.some((word) => sourceWords.has(word)) && [...itemWords].every((word) => sourceWords.has(word) || /^\d+$/.test(word)))
      // Nothing that names anything: "the offline library", "local documents".
      || !itemWords.size;
    return named ? "named" : "unknown";
  };

  // A source named on the sources line itself may end in a colon, with what it says after it.
  const inline = head.split(/;| \| /).map((item) => clean(strip(item.trim(), ":", { start: false }))).filter(Boolean);
  const listed = bullets.map(clean).filter(Boolean);
  // Which of the two holds the sources? Under a line that only says "Sources:", the list. Under a line that names
  // its source itself ("**Bron:** manual, page 12"), the list is the answer going on. A line that describes and
  // ends in a colon ("Source: offline library, TV manuals:") opens the list, when the list holds a known source.
  const describes = strip(head.trim(), "*_ \t", { start: false }).endsWith(":") && listed.some((item) => judge(item) === "named");
  for (const item of !inline.length || describes ? listed : inline) if (judge(item) === "unknown") flag(item);
  return [...unverified];
}
