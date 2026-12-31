// `arviro eval`: ask a fixed list of questions to one or more models, through exactly the code the Chat tab
// uses, and measure what small local models get wrong: not searching, searching the wrong source, not reading,
// missing the facts, giving no answer, and naming sources they never saw.
// The questions are the owner's, about the owner's library; examples/eval.example.json shows the format.
import fs from "node:fs";
import path from "node:path";
import { saysNotFound } from "./answers.js";
import { createChat, outsideCode, unloadModel } from "./chat.js";
import { ConfigError } from "./config.js";
import { cleanImage, MAX_IMAGE_BYTES, MAX_IMAGES } from "./images.js";
import { languageByCode, translateRequest } from "./ui/languages.js";
import { normalizeComparable } from "./text.js";
import { WEB_SOURCE } from "./web.js";

export { saysNotFound };

const MAX_QUESTIONS = 500;
/**
 * The questions of an eval file: { questions: [...] } or a plain list. Each question is
 * { question, source?: id or [ids], facts?: [[alternatives], ...], expect?: "answer" | "not-found" | "make" | "translate", image?: file or [files] }.
 * "make" is a request to make something in code (a page, a script, a drawing); see `madeProblem`.
 * "translate" is a request to translate a text the question gives: it needs no lookup, and a question inside the text
 * is to be translated, not answered (the facts can hold words of the translation). `translate: "es"` asks it the way
 * the Translate choice of the chat page does: the question is the text, and the turn only translates it.
 * `image` is a photo that goes with the question (JPEG, PNG, WebP or GIF), relative to the questions file.
 * A source matches when a searched source id equals it or starts with it ("wikipedia" matches "wikipedia_nl_all").
 */
/** A photo of a question: the file, relative to the questions file, as base64. */
function photoFrom(given, questionsFile, label) {
  if (typeof given !== "string" || !given.trim()) throw new ConfigError(`${label}: "image" is the path of a picture file, or a list of them.`);
  const file = path.resolve(path.dirname(questionsFile), given);
  let data;
  try {
    if (fs.statSync(file).size > MAX_IMAGE_BYTES) throw new ConfigError(`${label}: the image ${given} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
    data = fs.readFileSync(file).toString("base64");
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${label}: cannot read the image ${given}: ${error.code || error.message}`);
  }
  try { return cleanImage(data); }
  catch { throw new ConfigError(`${label}: ${given} is not a JPEG, PNG, WebP or GIF picture.`); }
}

export function loadEvalQuestions(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { throw new ConfigError(`Cannot read the questions in ${file}: ${error.code || error.message}`); }
  const list = Array.isArray(raw) ? raw : raw?.questions;
  if (!Array.isArray(list) || !list.length) throw new ConfigError(`${file} has no questions: give a list, or { "questions": [...] }.`);
  if (list.length > MAX_QUESTIONS) throw new ConfigError(`${file} has more than ${MAX_QUESTIONS} questions.`);
  return list.map((entry, index) => {
    const label = `question ${index + 1}`;
    const item = typeof entry === "string" ? { question: entry } : entry;
    if (!item || typeof item !== "object" || typeof item.question !== "string" || item.question.trim().length < 2) throw new ConfigError(`${label} needs a "question".`);
    const facts = (item.facts ?? []).map((fact) => (Array.isArray(fact) ? fact : [fact]).map(String).filter((alternative) => alternative.trim()));
    if (facts.some((fact) => !fact.length)) throw new ConfigError(`${label}: every fact needs at least one wording.`);
    const translateTo = item.translate == null ? null : languageByCode(item.translate);
    if (item.translate != null && !translateTo) throw new ConfigError(`${label}: "translate" is the code of a language, such as "es".`);
    const expect = item.expect ?? (translateTo ? "translate" : "answer");
    if (!["answer", "not-found", "make", "translate"].includes(expect)) throw new ConfigError(`${label}: "expect" is "answer", "not-found", "make" or "translate".`);
    const sources = item.source == null ? [] : (Array.isArray(item.source) ? item.source : [item.source]).map(String);
    // Where the answer stands, for `--places`: a document of a source, and the page (of the file, for a PDF) or the
    // line in it. A list when the answer stands in several places that are all right.
    const places = (item.place == null ? [] : Array.isArray(item.place) ? item.place : [item.place]).map((given) => {
      const { source, path: document, page, line } = given && typeof given === "object" ? given : {};
      const number = page ?? line;
      if (typeof source !== "string" || typeof document !== "string" || !source || !document || !Number.isInteger(number) || number < 1 || (page != null && line != null)) {
        throw new ConfigError(`${label}: "place" is { "source", "path", and "page" or "line" }, the page or line as a whole number, or a list of such places.`);
      }
      return { source, path: document, ...(page != null ? { page } : { line }) };
    });
    const words = (item.words ?? []).map(String).filter((wording) => wording.trim().length >= 2);
    const images = (item.image == null ? [] : Array.isArray(item.image) ? item.image : [item.image]).map((given) => photoFrom(given, file, label));
    if (images.length > MAX_IMAGES) throw new ConfigError(`${label}: at most ${MAX_IMAGES} images.`);
    return { question: item.question.trim(), sources, facts, expect, ...(item.note ? { note: String(item.note) } : {}), ...(places.length ? { places } : {}), ...(words.length ? { words } : {}), ...(images.length ? { images } : {}), ...(translateTo ? { translate: translateTo.code } : {}) };
  });
}

// The places measure: the first screen is what a search shows by default; the lists without the limit per
// document go this far.
const PLACES_SCREEN = 5;
const PLACES_DEEP = 200;

/** Whether a search result is the passage of a place: the page of a PDF, or the passage that holds the line. */
function holdsPlace(result, place) {
  if (result.read?.path !== place.path) return false;
  if (place.page != null) return result.page === place.page;
  if (!result.lines) return false;
  const [first, last] = result.lines.split("-").map(Number);
  return first <= place.line && place.line <= last;
}

/** A place in a list: { rank, words, meaning, chars } of the first result that holds it, or null. */
function placeIn(results, place) {
  const at = results.findIndex((result) => holdsPlace(result, place));
  if (at < 0) return null;
  const { ranks = {}, chars = null, passage = null, read } = results[at];
  return { rank: at + 1, words: ranks.words ?? null, meaning: ranks.meaning ?? null, promoted: Boolean(ranks.promoted), passage, chars, offset: read.offset };
}

/** What one search shows of a place: among the results, or among the other places of its document (`also`). */
function shownBy(found, place, offset) {
  const at = found.results.findIndex((result) => holdsPlace(result, place));
  const also = offset != null && found.results.some((result) => result.read?.path === place.path && (result.also || []).some((other) => other.read.offset === offset));
  return { shown: at < 0 ? null : at + 1, also };
}

/**
 * Where the passage with the answer comes in a search, without a model: for each question with a `place` (or
 * several places that are all right), and for each of its wordings (the question itself, then its `words`):
 * - `shown`: its place on the first screen of a search of the source, as a model gets it; `also`: among the other
 *   places of its document on that screen;
 * - `source` and `document`: its place in the source and inside its own document without the limit per document,
 *   with its place in each half of the search (`words`, `meaning`; null is "not among the candidates of that
 *   half"), the number of candidates of each half, and for the document how many passages it has.
 * null is "not found". Of several places the best one counts. Nothing of a document's text is in the result.
 */
export async function measurePlaces(arviro, questions, { scope = "all" } = {}) {
  const rows = [];
  for (const [index, item] of questions.entries()) {
    if (!item.places) continue;
    const wordings = [];
    for (const wording of [item.question, ...(item.words || [])]) {
      let best = null;
      for (const place of item.places) {
        const entry = { wording, place, shown: null, also: false, source: null, document: null };
        try {
          const inside = await arviro.search({ source: place.source, query: wording, pathPrefix: place.path, limit: PLACES_DEEP }, scope, { deep: true });
          const within = placeIn(inside.results, place);
          const counts = (explain) => ({ wordsOf: explain?.lexicalCandidates ?? null, meaningOf: explain?.semanticCandidates ?? null });
          // A page can hold several passages: `passage` says which one of the document came first in each list.
          const found = (list) => ({ rank: list?.rank ?? null, words: list?.words ?? null, meaning: list?.meaning ?? null, promoted: list?.promoted ?? false, passage: list?.passage ?? null });
          entry.document = { ...found(within), ...counts(inside.explain), passages: inside.explain?.passages ?? null, chars: within?.chars ?? null };
          const wide = await arviro.search({ source: place.source, query: wording, limit: PLACES_DEEP }, scope, { deep: true });
          const across = placeIn(wide.results, place);
          entry.source = { ...found(across), ...counts(wide.explain) };
          // What another place of the document points to: the page, or the first line of the passage.
          const offset = place.page ?? within?.offset ?? across?.offset ?? null;
          entry.offset = offset;
          Object.assign(entry, shownBy(await arviro.search({ source: place.source, query: wording, limit: PLACES_SCREEN }, scope), place, offset));
        } catch (error) {
          entry.error = error.message;
        }
        const score = (candidate) => [candidate.shown ?? 999, candidate.also ? 0 : 1, candidate.document?.rank ?? 999];
        if (!best || String(score(entry).map((value) => String(value).padStart(3, "0"))) < String(score(best).map((value) => String(value).padStart(3, "0")))) best = entry;
      }
      wordings.push(best);
    }
    rows.push({ number: index + 1, question: item.question, wordings });
  }
  return rows;
}

/**
 * The searches a model really made, from the saved answers of an eval run (`rows`: each with its question and its
 * `searches`), asked again of the index as it is now: for each row of a question with a place, how many of its
 * searches showed the place among their results, and how many among the other places of its document.
 */
export async function replayPlaces(arviro, questions, rows, { scope = "all", measured = [] } = {}) {
  const byQuestion = new Map(questions.map((item, index) => [item.question, { item, number: index + 1 }]).filter(([, known]) => known.item.places));
  // The first line of the passage of a place in a text document, as the measure of the wordings found it.
  const key = (place) => `${place.source}\u0000${place.path}\u0000${place.page ?? `line ${place.line}`}`;
  const offsets = new Map();
  for (const row of measured) for (const entry of row.wordings) if (entry.offset != null && !offsets.has(key(entry.place))) offsets.set(key(entry.place), entry.offset);
  const replayed = [];
  for (const row of rows) {
    const known = byQuestion.get(String(row?.question || "").trim());
    if (!known || !Array.isArray(row.searches)) continue;
    // Whether that answer had all its facts: then a place that was not shown was not needed, and a place that was
    // shown and still gave a wrong answer is the model's miss, not the search's.
    const right = Number.isInteger(row.factsTotal) && row.factsTotal > 0 ? row.factsFound === row.factsTotal : null;
    const entry = { number: known.number, question: known.item.question, ...(row.model ? { model: row.model } : {}), ...(row.file ? { file: row.file } : {}), ...(row.run ? { run: row.run } : {}), right, searches: 0, shown: 0, also: 0, inside: 0, empty: 0, errors: 0 };
    for (const search of row.searches) {
      const places = known.item.places.filter((place) => place.source === search.source);
      // A search of another source than the answer's cannot show it; it counts as a search that did not.
      entry.searches += 1;
      if (search.pathPrefix) entry.inside += 1;
      // The web is not asked again: what it gave then is not what it gives now.
      if (search.source === WEB_SOURCE) continue;
      try {
        const found = await arviro.search({ source: search.source, query: search.query, pathPrefix: search.pathPrefix || "", limit: PLACES_SCREEN }, scope);
        // A search that comes back empty is where the model has to decide: another source, other words, or "not found".
        if (!found.results.length) entry.empty += 1;
        const seen = places.map((place) => shownBy(found, place, place.page ?? offsets.get(key(place)) ?? null));
        if (seen.some((one) => one.shown != null)) entry.shown += 1;
        else if (seen.some((one) => one.also)) entry.also += 1;
      } catch {
        entry.errors += 1;
      }
    }
    replayed.push(entry);
  }
  return replayed;
}

const rankText = (value) => (value == null ? "-" : String(value));

/** One line per wording: places and counts only, nothing of a document's text. */
export function formatPlaces(row) {
  return row.wordings.map((entry, at) => {
    const head = at === 0 ? `${String(row.number).padStart(3)}.` : "    ";
    const wording = `${at === 0 ? "" : "other words: "}${entry.wording.slice(0, 60)}`;
    if (entry.error) return `${head}  ERROR ${entry.error}  ${wording}`;
    const screen = entry.shown ? `screen ${entry.shown}` : entry.also ? "screen + (other place)" : "screen -";
    const half = (list) => `words ${rankText(list.words)}/${rankText(list.wordsOf)}, meaning ${rankText(list.meaning)}/${rankText(list.meaningOf)}`;
    // "*": the passage was promoted for a rare word or a document's name, whatever its place in the halves.
    const mark = (list) => `${rankText(list.rank)}${list.promoted ? "*" : ""}`;
    const source = `source ${mark(entry.source)} (${half(entry.source)})`;
    const document = `document ${mark(entry.document)} of ${rankText(entry.document.passages)} (${half(entry.document)}${entry.document.chars ? `, ${entry.document.chars} chars` : ""})`;
    return `${head}  ${screen.padEnd(24)}${source.padEnd(46)}${document.padEnd(62)}${wording}`;
  }).join("\n");
}

/** The replayed answers of one question on one line; the answers one by one are in the saved file. */
export function formatReplay(replayed) {
  const byNumber = new Map();
  for (const entry of replayed) byNumber.set(entry.number, [...(byNumber.get(entry.number) || []), entry]);
  return [...byNumber].sort(([a], [b]) => a - b).map(([number, entries]) => {
    const sum = (pick) => entries.reduce((total, entry) => total + pick(entry), 0);
    const shown = entries.filter((entry) => entry.shown > 0).length;
    const reach = entries.filter((entry) => entry.shown > 0 || entry.also > 0).length;
    const failed = sum((entry) => entry.errors);
    return `${String(number).padStart(3)}.  ${entries.length} ${entries.length === 1 ? "answer" : "answers"}, ${sum((entry) => entry.searches)} searches (${sum((entry) => entry.inside)} inside a document, ${sum((entry) => entry.empty)} empty): the place among the results in ${shown}, among the results or the other places in ${reach}${failed ? `, ${failed} searches failed` : ""}  ${entries[0].question.slice(0, 60)}`;
  }).join("\n");
}

/** The counts over the questions, by the words of the question itself and by the best of its wordings. */
export function summarizePlaces(rows, replayed = null) {
  const table = (pick) => {
    const count = (test) => rows.filter((row) => pick(row).some((entry) => !entry.error && test(entry))).length;
    const none = (test) => rows.filter((row) => pick(row).every((entry) => entry.error || test(entry))).length;
    return {
      screen: count((entry) => entry.shown != null),
      screenOrAlso: count((entry) => entry.shown != null || entry.also),
      documentFirst5: count((entry) => entry.document.rank != null && entry.document.rank <= 5),
      documentFirst10: count((entry) => entry.document.rank != null && entry.document.rank <= 10),
      notFound: none((entry) => entry.document.rank == null),
      // Inside the document: not among the candidates of a half at all.
      noWords: none((entry) => entry.document.words == null),
      noMeaning: none((entry) => entry.document.meaning == null),
    };
  };
  return {
    questions: rows.length,
    question: table((row) => row.wordings.slice(0, 1)),
    anyWording: table((row) => row.wordings),
    ...(replayed ? { replay: {
      answers: replayed.length,
      shown: replayed.filter((entry) => entry.shown > 0).length,
      shownOrAlso: replayed.filter((entry) => entry.shown > 0 || entry.also > 0).length,
      never: replayed.filter((entry) => !entry.shown && !entry.also).length,
      searches: replayed.reduce((sum, entry) => sum + entry.searches, 0),
      // Searches that come back empty now, and the answers that met one.
      emptySearches: replayed.reduce((sum, entry) => sum + entry.empty, 0),
      answersWithEmpty: replayed.filter((entry) => entry.empty > 0).length,
      // Against the facts of the answers that have facts: is a miss the search's or the model's?
      ...crossed(replayed),
    } } : {}),
  };
}

/** Shown or not against right or wrong, once for the results alone and once with the other places. */
function crossed(replayed) {
  const scored = replayed.filter((entry) => entry.right != null);
  const table = (shown) => ({
    shownRight: scored.filter((entry) => shown(entry) && entry.right).length,
    shownWrong: scored.filter((entry) => shown(entry) && !entry.right).length,
    notShownRight: scored.filter((entry) => !shown(entry) && entry.right).length,
    notShownWrong: scored.filter((entry) => !shown(entry) && !entry.right).length,
  });
  return { scored: scored.length, byResults: table((entry) => entry.shown > 0), byResultsOrAlso: table((entry) => entry.shown > 0 || entry.also > 0) };
}

const PLACES_COLUMNS = [["first screen", "screen"], ["or other place", "screenOrAlso"], ["doc first 5", "documentFirst5"], ["doc first 10", "documentFirst10"], ["not found", "notFound"], ["no words", "noWords"], ["no meaning", "noMeaning"]];

export function formatPlacesSummary(summary) {
  const line = (title, counts) => `${title.padEnd(22)}${PLACES_COLUMNS.map(([, key]) => String(counts[key]).padStart(16)).join("")}`;
  const lines = [
    `${summary.questions} ${summary.questions === 1 ? "question" : "questions"} with a place`,
    `${"".padEnd(22)}${PLACES_COLUMNS.map(([title]) => title.padStart(16)).join("")}`,
    line("the question's words", summary.question),
    line("any of the wordings", summary.anyWording),
  ];
  if (summary.replay) {
    const { replay } = summary;
    lines.push(`replayed: ${replay.answers} saved answers with ${replay.searches} searches; the place was among the results of a search in ${replay.shown}, among the results or the other places in ${replay.shownOrAlso}, in neither in ${replay.never}`);
    lines.push("  (the searches are asked of the index and the program as they are now: answers saved by a version without other places were not shown them)");
    lines.push(`  ${replay.emptySearches} of the searches come back empty, in ${replay.answersWithEmpty} of the answers`);
    if (replay.scored) {
      const cross = (title, table) => `  ${title.padEnd(34)}shown and right ${String(table.shownRight).padStart(4)}   shown and wrong ${String(table.shownWrong).padStart(4)}   not shown and right ${String(table.notShownRight).padStart(4)}   not shown and wrong ${String(table.notShownWrong).padStart(4)}`;
      lines.push(`  of the ${replay.scored} answers with facts ("right" is all its facts):`);
      lines.push(cross("by the results", replay.byResults));
      lines.push(cross("by the results or other places", replay.byResultsOrAlso));
    }
  }
  return lines.join("\n");
}

/** The saved rows of eval answer files (JSON lines; the first line of a file is its summary). */
export function loadSavedRows(files) {
  const rows = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); }
    catch (error) { throw new ConfigError(`Cannot read the saved answers in ${file}: ${error.code || error.message}`); }
    let run = null;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { throw new ConfigError(`${file} is not a file of saved answers (JSON lines).`); }
      // The first line of a file holds its summary, and its run when the model was asked several times.
      if (row && row.summary && Number.isInteger(row.run)) run = row.run;
      if (row && typeof row.question === "string") rows.push({ ...row, file: path.basename(file), ...(run ? { run } : {}) });
    }
  }
  return rows;
}

/** One JSON line per question and wording, then per replayed answer, under a first line with the counts. */
export function savePlaces(rows, replayed, summary, folder, stamp = new Date().toISOString().replace(/[:.]/g, "-")) {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${stamp}-places.jsonl`);
  const lines = [{ places: summary }, ...rows.flatMap((row) => row.wordings.map((entry, at) => ({ number: row.number, question: row.question, wordingNumber: at, ...entry }))), ...(replayed || []).map((entry) => ({ replay: true, ...entry }))];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

/** The facts an answer contains: each fact counts when one of its wordings is in the answer, ignoring case and accents. */
export function factsIn(answer, facts) {
  const text = normalizeComparable(answer);
  return facts.filter((fact) => fact.some((wording) => text.includes(normalizeComparable(wording))));
}

// After a question to the user, one more sentence of at most this many characters can follow.
const AFTER_QUESTION = 200;

/**
 * Whether an answer ends with a question to the user ("Is de buurvrouw iemand uit de wiki?"), also when its last
 * paragraph opens with that question and adds one sentence ("Shall I search the cooking source? It often has this.").
 */
export function asksBack(answer) {
  const text = String(answer || "").trim();
  let end = text.length;
  while (end > 0 && "\"'”’»)*_ ".includes(text[end - 1])) end -= 1;
  if (end > 0 && text[end - 1] === "?") return true;
  const paragraph = text.slice(text.lastIndexOf("\n\n") + 1).trim();
  const mark = paragraph.indexOf("?");
  if (mark < 0) return false;
  // The question is the first sentence of the paragraph, and one sentence follows it.
  const before = paragraph.slice(0, mark);
  const after = paragraph.slice(mark + 1).trim();
  const sentenceEnd = (part) => part.includes(". ") || part.includes("! ") || part.includes("? ") || part.includes("\n");
  return !sentenceEnd(before) && after.length <= AFTER_QUESTION && !sentenceEnd(after) && !after.includes("?");
}

// An answer this short that ends with a question is the question, not an answer with an offer at the end.
const SHORT_ANSWER = 300;

/**
 * Whether the model asked back instead of answering: the answer ends with a question and holds no answer of its
 * own. A full answer that ends with an offer ("Wil je ook weten hoe je het bewaart?") is an answer.
 * @param {string} answer
 * @param {{ expect: string, facts: string[][] }} item
 * @param {number} factsFound
 */
export function askedInstead(answer, item, factsFound) {
  if (!asksBack(answer)) return false;
  if (item.expect === "not-found") return !saysNotFound(answer);
  if (item.facts.length) return factsFound === 0;
  return String(answer).trim().length <= SHORT_ANSWER;
}

/**
 * What is wrong with the answer to a request to make something in code, or null: the answer holds one code block,
 * closed, and a web page or a drawing in it runs to its closing tag. Whether the facts are in it is counted as for
 * any answer. Splits only, so linear in the length of the answer.
 */
export function madeProblem(answer) {
  const parts = String(answer || "").split("```");
  if (parts.length === 1) return "no code block";
  if (parts.length % 2 === 0) return "code block not closed";
  if (parts.length > 3) return `${(parts.length - 1) / 2} code blocks`;
  const code = parts[1].trim();
  const start = code.slice(0, 300).toLowerCase();
  const end = code.slice(-40).toLowerCase();
  if ((start.includes("<!doctype html") || start.includes("<html")) && !end.endsWith("</html>")) return "page not complete";
  if (start.includes("<svg") && !start.includes("<html") && !start.includes("<!doctype html") && !end.endsWith("</svg>")) return "drawing not complete";
  return null;
}

// From this many searches for one question on, the line says so: one or two searches usually find it.
export const MANY_SEARCHES = 4;

/** One question through the chat: what the model did and how the answer scores. */
async function askOne(chat, model, item, sessionKey, web = false) {
  const started = Date.now();
  // With the web switched on (--web): how often the web was searched and how many of its pages were read.
  const row = { question: item.question, model, searched: [], searches: [], repeated: 0, reads: 0, ...(web ? { webSearches: 0, webReads: 0 } : {}), answer: "", seconds: 0 };
  const searches = new Set();
  // The web pages that were read, each counted once however many parts of it were read.
  const webPages = new Set();
  try {
    const language = item.translate ? languageByCode(item.translate) : null;
    const content = language ? translateRequest(language, item.question) : item.question;
    for await (const event of chat.run({ messages: [{ role: "user", content, ...(item.images ? { images: item.images } : {}) }], model, sessionKey, web, ...(language ? { translate: language.code } : {}) })) {
      if (event.type === "tool" && event.name === "search_library") {
        row.searched.push(String(event.args?.source || ""));
        if (web && event.args?.source === WEB_SOURCE) row.webSearches += 1;
        // The words too, so that the saved answers show what the model searched for.
        row.searches.push({ source: String(event.args?.source || ""), query: String(event.args?.query || ""), ...(event.args?.pathPrefix ? { pathPrefix: String(event.args.pathPrefix) } : {}) });
        // The same search again (same source, same words): the repeat guard answers it, but it costs a round.
        const key = `${event.args?.source}\u0000${normalizeComparable(event.args?.query)}\u0000${event.args?.pathPrefix || ""}`;
        if (searches.has(key)) row.repeated += 1;
        searches.add(key);
      }
      if (event.type === "tool" && event.name === "calculate") row.calculations = (row.calculations || 0) + 1;
      if (event.type === "tool" && event.name === "read_document") {
        row.reads += 1;
        if (web && event.args?.source === WEB_SOURCE) { webPages.add(String(event.args?.path || "")); row.webReads = webPages.size; }
      }
      if (event.type === "message" && event.message.role === "assistant" && !event.message.tool_calls) row.answer = event.message.content;
      // The answer before the check round (chat.check), to score the check itself.
      if (event.type === "draft") row.firstAnswer = event.message.content;
      if (event.type === "turn") {
        // What the model read and what its searches showed: the saved answers then say why a source was pointed out.
        const brief = (items) => items.map((item) => ({ source: item.source, ...(item.path ? { path: item.path } : {}), ...(item.title ? { title: item.title } : {}) }));
        Object.assign(row, { unverified: event.unverified, figures: event.figures || [], ranOut: Boolean(event.ranOut), rescued: event.rescued, thinkCut: event.thinkCut, reasked: event.reasked || 0, repeatStopped: event.repeatStopped || 0, checked: Boolean(event.checked), checkChanged: Boolean(event.checkChanged), rounds: event.rounds,
          // The turn went through the writing step (chat.write).
          ...(event.made ? { made: true } : {}),
          // A check answer that was set aside (empty, cut off, or far shorter than the first answer), to judge that rule by.
          ...(event.checkSetAside ? { checkSetAside: true, checkAnswer: String(event.checkAnswer || "") } : {}), documentsRead: brief(event.read), documentsSeen: brief(event.seen) });
      }
    }
  } catch (error) {
    row.error = error.message;
  }
  row.seconds = Math.round((Date.now() - started) / 100) / 10;
  const found = factsIn(row.answer, item.facts);
  // A question the library cannot answer was written for the library alone: with the web switched on, an answer
  // after a web search is not a miss. It is counted by itself.
  const fromWeb = item.expect === "not-found" && Boolean(row.webSearches) && !saysNotFound(row.answer) && !askedInstead(row.answer, item, 0);
  if (fromWeb) row.answeredFromWeb = true;
  Object.assign(row, {
    factsFound: found.length,
    factsTotal: item.facts.length,
    missing: item.facts.filter((fact) => !found.includes(fact)).map((fact) => fact[0]),
    rightSource: item.sources.length ? row.searched.some((id) => item.sources.some((wanted) => id === wanted || id.startsWith(wanted))) : null,
    // A model that answers with a question of its own has not answered yet: that is neither right nor wrong.
    // What is made may end with an offer; the words of the answer are the text around the code.
    askedBack: askedInstead(item.expect === "make" ? outsideCode(row.answer) : row.answer, item, found.length),
    notFoundOk: item.expect === "not-found" ? (saysNotFound(row.answer) ? true : askedInstead(row.answer, item, 0) || fromWeb ? null : false) : null,
    empty: !row.answer.trim() || row.answer.startsWith("[The model"),
    // A request to make something: what is wrong with the result, or null when it is whole.
    ...(item.expect === "make" ? { madeProblem: madeProblem(row.answer) } : {}),
    // A request to translate a given text: it is no question for the library.
    ...(item.expect === "translate" ? { translation: true } : {}),
  });
  if (row.checked) row.factsBeforeCheck = factsIn(row.firstAnswer || "", item.facts).length;
  return row;
}

/** A turn in which the model did nothing: no search and no answer. It counts as not answered, and only as that. */
const didNothing = (row) => row.empty && !row.searched.length;

/** Totals per model. Percentages are of the questions they apply to. */
export function summarize(model, rows) {
  const count = (test) => rows.filter(test).length;
  const share = (part, whole) => (whole ? Math.round((part / whole) * 100) : null);
  // What the model did with the library is measured over the turns in which it did something, of the questions for
  // the library: a request to translate a given text is counted by itself.
  const acted = rows.filter((row) => !didNothing(row) && !row.translation);
  const translations = rows.filter((row) => row.translation);
  const withSource = acted.filter((row) => row.rightSource !== null);
  const notFound = rows.filter((row) => row.notFoundOk !== null);
  const factsTotal = rows.reduce((sum, row) => sum + row.factsTotal, 0);
  return {
    model,
    questions: rows.length,
    errors: count((row) => row.error),
    answered: count((row) => !row.empty && !row.error),
    facts: share(rows.reduce((sum, row) => sum + row.factsFound, 0), factsTotal),
    searched: share(acted.filter((row) => row.searched.length > 0).length, acted.length),
    rightSource: share(withSource.filter((row) => row.rightSource).length, withSource.length),
    read: share(acted.filter((row) => row.reads > 0).length, acted.length),
    notFound: share(notFound.filter((row) => row.notFoundOk).length, notFound.length),
    madeUpSources: rows.reduce((sum, row) => sum + (row.unverified?.length || 0), 0),
    // Answers with a figure that no search result, no document read and nothing said in the conversation holds
    // (src/figures.js): a number from the model's memory, or one it worked out or rounded itself.
    ownFigures: count((row) => row.figures?.length > 0),
    // Questions for which the lookups ran out (chat.maxRounds) before the model answered.
    ranOut: count((row) => row.ranOut),
    repeatedSearches: rows.reduce((sum, row) => sum + (row.repeated || 0), 0),
    searchesAverage: rows.length ? Math.round((rows.reduce((sum, row) => sum + row.searched.length, 0) / rows.length) * 10) / 10 : 0,
    askedBack: count((row) => row.askedBack),
    rescued: count((row) => row.rescued),
    thinkCut: count((row) => row.thinkCut),
    reasked: count((row) => row.reasked),
    // Answers in which a round was stopped because the model kept writing the same words.
    repeatStopped: count((row) => row.repeatStopped),
    // Requests to translate a given text, and those for which the model searched all the same.
    ...(translations.length ? { translations: translations.length, translationsSearched: translations.filter((row) => row.searched.length > 0).length } : {}),
    // The check round (chat.check): how often it ran, how often it changed the answer, and the facts without it.
    checked: count((row) => row.checked),
    checkChanged: count((row) => row.checkChanged),
    checkSetAside: count((row) => row.checkSetAside),
    factsBeforeCheck: share(rows.reduce((sum, row) => sum + (row.checked ? row.factsBeforeCheck : row.factsFound), 0), factsTotal),
    // The writing step (chat.write): how often it ran, and how many of the requests to make something gave a whole result.
    made: count((row) => row.made),
    madeOk: share(count((row) => row.madeProblem === null), count((row) => row.madeProblem !== undefined)),
    secondsAverage: rows.length ? Math.round((rows.reduce((sum, row) => sum + row.seconds, 0) / rows.length) * 10) / 10 : 0,
    // The web switched on (--web): the questions that went to the web, the searches and pages there, and the
    // questions the library cannot answer that were answered from the web.
    ...(rows.some((row) => row.webSearches !== undefined) ? {
      webQuestions: count((row) => row.webSearches > 0),
      webSearches: rows.reduce((sum, row) => sum + (row.webSearches || 0), 0),
      webReads: rows.reduce((sum, row) => sum + (row.webReads || 0), 0),
      notFoundFromWeb: count((row) => row.answeredFromWeb),
    } : {}),
  };
}

export const MAX_RUNS = 20;

/** The chat settings that decide what a run measures, to tell saved runs apart. */
export function evalSettings(config, { web = false } = {}) {
  const { check, think, thinkBudget, checkThink, checkThinkBudget, numPredict, maxRounds, write, writeThink, writeThinkBudget, writeNumPredict } = config.chat;
  return { check, think, thinkBudget, checkThink: checkThink ?? think, checkThinkBudget, numPredict, maxRounds,
    ...(write === "off" ? {} : { write, writeThink: writeThink ?? think, writeThinkBudget, writeNumPredict }),
    // The web switched on for every question (--web), where the owner has switched it on (web.search).
    ...(web && config.web?.search ? { web: true } : {}) };
}

/** "check always; thinking xhigh, at most 12000 tokens; in the check round high, at most 4000 tokens" */
export function formatSettings(settings) {
  const level = (value) => (value === null ? "as the model likes" : value === true ? "on" : value === false ? "off" : value);
  const budget = (tokens) => (tokens > 0 ? `at most ${tokens} tokens` : "no limit");
  const parts = [`check ${settings.check}`, `thinking ${level(settings.think)}, ${budget(settings.thinkBudget)}`];
  if (settings.check !== "off" && (settings.checkThink !== settings.think || settings.checkThinkBudget !== settings.thinkBudget)) parts.push(`in the check round ${level(settings.checkThink)}, ${budget(settings.checkThinkBudget)}`);
  if (settings.write && settings.write !== "off") parts.push(`write ${settings.write}, thinking in the write round ${level(settings.writeThink)}, ${budget(settings.writeThinkBudget)}`);
  if (settings.web) parts.push("the web switched on");
  return parts.join("; ");
}

/**
 * Ask every question to every model, one after the other, `runs` times per model. Each question is its own
 * conversation and its own guard session, so one question's calls do not count against the next.
 * A model does not answer the same way twice; several runs show how far its numbers move by themselves.
 * Between runs the model that just ran is unloaded.
 * `web`: every question is asked with the web switched on, as a reader of the chat page can do per conversation.
 * @returns {Promise<{ model: string, run: number, rows: object[], summary: object }[]>} one entry per model and run
 */
export async function runEval({ getArviro, guard, version, models, questions, runs = 1, web = false, log = () => {}, fetchImpl = fetch, onRow = () => {} }) {
  const chat = createChat({ getArviro, guard, version, log, fetchImpl });
  const { config } = getArviro();
  const url = config.chat.url || config.embedding.url;
  const results = [];
  for (const model of models) {
    for (let run = 1; run <= runs; run += 1) {
      // Each run starts from a freshly loaded model: Ollama slows down when it serves one conversation after
      // another for a long time, and then the seconds of a later run say nothing about the model.
      if (results.length && url) await unloadModel(url, results.at(-1).model, fetchImpl);
      const rows = [];
      for (const [index, item] of questions.entries()) {
        const row = await askOne(chat, model, item, `eval:${model}:${run}:${index}:${Date.now()}`, web);
        rows.push(row);
        onRow(row, index, run);
      }
      results.push({ model, run, rows, summary: summarize(model, rows), settings: evalSettings(config, { web }) });
    }
  }
  return results;
}

/** The results per model, in the order the models were asked: [model, its runs]. */
function perModel(results) {
  const models = new Map();
  for (const result of results) models.set(result.model, [...(models.get(result.model) || []), result]);
  return [...models];
}

/**
 * Each number of a model's summaries over its runs: { mean, min, max }, or null where it does not apply.
 * @param {object[]} summaries the summaries of one model
 */
export function spread(summaries) {
  const out = { model: summaries[0].model, runs: summaries.length };
  for (const key of Object.keys(summaries[0])) {
    if (key === "model") continue;
    const values = summaries.map((summary) => summary[key]).filter((value) => typeof value === "number");
    out[key] = values.length
      ? { mean: Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10, min: Math.min(...values), max: Math.max(...values) }
      : null;
  }
  return out;
}

/** Write the rows of each model and run, answers included, as JSON lines in `folder`. Returns the files written. */
export function saveEval(results, folder, stamp = new Date().toISOString().replace(/[:.]/g, "-")) {
  fs.mkdirSync(folder, { recursive: true });
  return perModel(results).flatMap(([model, runs]) => runs.map(({ run, rows, summary, settings }) => {
    const file = path.join(folder, `${stamp}-${model.replace(/[^A-Za-z0-9._-]+/g, "_")}${runs.length > 1 ? `-run${run}` : ""}.jsonl`);
    const first = { summary, ...(runs.length > 1 ? { run, runs: runs.length } : {}), ...(settings ? { settings } : {}) };
    fs.writeFileSync(file, `${[first, ...rows].map((row) => JSON.stringify(row)).join("\n")}\n`);
    return file;
  }));
}

/** "wikipedia x4, library" for a list of searched sources. */
function groupCounts(ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  return [...counts].map(([id, count]) => (count > 1 ? `${id} x${count}` : id)).join(", ");
}

/** At most three items of at most 60 characters each: the whole text is in the saved answers. */
function shorten(items) {
  const cut = items.slice(0, 3).map((item) => (item.length > 60 ? `${item.slice(0, 57)}...` : item));
  return `${cut.join("; ")}${items.length > 3 ? ` (+${items.length - 3})` : ""}`;
}

/** One line per question while it runs. */
export function formatRow(row, index) {
  const parts = [`${String(index + 1).padStart(3)}.`, `${row.seconds}s`.padStart(7)];
  if (row.error) parts.push(`ERROR ${row.error}`);
  else {
    if (!didNothing(row)) parts.push(row.searched.length ? `searched ${groupCounts(row.searched)}` : "no search");
    if (row.repeated) parts.push(`REPEATED SEARCH x${row.repeated}`);
    else if (row.searched.length >= MANY_SEARCHES) parts.push(`MANY SEARCHES (${row.searched.length})`);
    if (row.rightSource === false && !didNothing(row)) parts.push("WRONG SOURCE");
    if (row.reads) parts.push(`read ${row.reads}`);
    if (row.webSearches) parts.push(`web: ${row.webSearches} ${row.webSearches === 1 ? "search" : "searches"}${row.webReads ? `, ${row.webReads} read` : ""}`);
    if (row.answeredFromWeb) parts.push("answered from the web");
    if (row.factsTotal) parts.push(`facts ${row.factsFound}/${row.factsTotal}${row.missing.length ? ` (missing: ${row.missing.join("; ")})` : ""}`);
    if (row.notFoundOk === false) parts.push("DID NOT SAY IT IS NOT THERE");
    if (row.askedBack) parts.push("ASKED BACK");
    if (row.empty) parts.push("NO ANSWER");
    if (row.unverified?.length) parts.push(`MADE-UP SOURCE: ${shorten(row.unverified)}`);
    if (row.figures?.length) parts.push(`figures no lookup showed: ${shorten(row.figures)}`);
    if (row.ranOut) parts.push("lookups ran out");
    if (row.calculations) parts.push(`calculated x${row.calculations}`);
    if (row.rescued) parts.push("second try");
    if (row.thinkCut) parts.push("thinking cut");
    if (row.reasked) parts.push("asked again");
    if (row.repeatStopped) parts.push("REPEATING: stopped");
    if (row.translation && row.searched.length) parts.push("SEARCHED FOR A TRANSLATION");
    if (row.made) parts.push("write step");
    if (row.madeProblem) parts.push(`NOT WHOLE: ${row.madeProblem}`);
    if (row.checked) parts.push(`${row.checkChanged ? "check changed the answer" : row.checkSetAside ? "check answer set aside" : "check kept the answer"}${row.factsTotal && row.factsBeforeCheck !== row.factsFound ? ` (facts before: ${row.factsBeforeCheck}/${row.factsTotal})` : ""}`);
  }
  return `${parts.join("  ")}  ${row.question.slice(0, 70)}`;
}

// The columns of the summary table: title, key in the summary, and whether it is a percentage.
const COLUMNS = [
  ["questions", "questions"], ["answered", "answered"], ["facts", "facts", true], ["searched", "searched", true], ["right source", "rightSource", true],
  ["read", "read", true], ["not-found ok", "notFound", true], ["asked back", "askedBack"], ["made-up sources", "madeUpSources"],
  ["answers with own figures", "ownFigures"], ["lookups ran out", "ranOut"],
  ["searches per question", "searchesAverage"], ["repeated searches", "repeatedSearches"], ["second tries", "rescued"], ["thinking cut", "thinkCut"],
  ["asked again", "reasked"], ["seconds", "secondsAverage"],
];
// Shown when a check round ran (chat.check): the facts before it stand next to the facts after it.
const CHECK_COLUMNS = [["checked", "checked"], ["check changed", "checkChanged"], ["check set aside", "checkSetAside"], ["facts before check", "factsBeforeCheck", true]];

// Shown for a run with the web switched on (--web).
const WEB_COLUMNS = [["web questions", "webQuestions"], ["web searches", "webSearches"], ["web pages read", "webReads"], ["not-found from web", "notFoundFromWeb"]];

// Shown when the questions hold requests to translate a given text.
const TRANSLATE_COLUMNS = [["translations", "translations"], ["translations searched", "translationsSearched"]];

// Shown when a round was stopped because the model kept writing the same words.
const REPEAT_COLUMNS = [["repeating stopped", "repeatStopped"]];

// Shown when the writing step ran (chat.write) or the questions hold requests to make something.
const MAKE_COLUMNS = [["write step", "made"], ["made whole", "madeOk", true]];

/**
 * The summary table, one line per model. A model that ran more than once gets the mean of its runs, with the
 * lowest and highest run behind it where they differ: "96.5% (93-100)".
 */
export function formatSummary(results) {
  const models = perModel(results);
  const several = models.some(([, runs]) => runs.length > 1);
  const columns = [...COLUMNS, ...(results.some((result) => result.summary.checked) ? CHECK_COLUMNS : []), ...(results.some((result) => result.summary.made || result.summary.madeOk !== null) ? MAKE_COLUMNS : []), ...(results.some((result) => result.summary.webQuestions !== undefined) ? WEB_COLUMNS : []), ...(results.some((result) => result.summary.repeatStopped) ? REPEAT_COLUMNS : []), ...(results.some((result) => result.summary.translations) ? TRANSLATE_COLUMNS : [])];
  const header = ["model", ...(several ? ["runs"] : []), ...columns.map(([title]) => title)];
  const rows = models.map(([model, runs]) => {
    const numbers = spread(runs.map((run) => run.summary));
    const cells = columns.map(([, key, isPercent]) => {
      if (!numbers[key] && numbers[key] !== null) return "-";
      const value = numbers[key];
      if (value === null) return "-";
      const unit = isPercent ? "%" : "";
      return value.min === value.max ? `${value.min}${unit}` : `${value.mean}${unit} (${value.min}-${value.max})`;
    });
    return [model, ...(several ? [String(runs.length)] : []), ...cells];
  });
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  return [header, ...rows].map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}
