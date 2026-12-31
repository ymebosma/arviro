// Reading an answer aloud with the voices of the device (the browser's speechSynthesis): nothing goes to the server.
// Only a voice that the device runs itself (localService) is used; a voice that a browser runs on a server of its
// maker would send the text off the device, which does not fit an offline library.
import { parseMarkdown } from "./markdown.js";

// What is surely a reference is not read: a link, a path from the root ("/kiwix/content/…"), a file name with the
// ending of a document ("manuals/first-aid.md"). A word with a slash in it is otherwise read: a dose ("15 mg/kg",
// "4x/dag", "1/2 tablet"), a blood pressure ("120/80") or "en/of" is worse missed than a path read aloud.
const FILE_END = /\.(?:md|txt|pdf|html?|docx?|odt|epub|csv|json|zim|pbf)$/i;
// The line that names the sources is for the reader's eyes, in the languages of the page.
const SOURCES_LINE = /^(?:bron|bronnen|source|sources|quelle|quellen|référence|références|fuente|fuentes)\s?:/i;
// Arviro's own notes in an answer ("[The answer was cut off …]", "[Arviro did not find …]") are for the reader's
// eyes; a note in square brackets that the model wrote ("[Let op: …]") is read.
const ARVIRO_NOTES = ["[Arviro ", "[The answer ", "[The model ", "[The translation "];

/** The plain text of an inline Markdown tree. */
function inlineText(parts) {
  return parts.map((part) => (typeof part === "string" ? part : part.type === "br" ? " " : inlineText(part.children))).join("");
}

const OPENING = "(\"'`[";
const CLOSING = ")\"'`].,;:!?";

/** Whether a word is surely a link, a path or a file name. */
function isReference(word) {
  let start = 0;
  let end = word.length;
  while (start < end && OPENING.includes(word[start])) start += 1;
  while (end > start && CLOSING.includes(word[end - 1])) end -= 1;
  const bare = word.slice(start, end);
  return bare.includes("://") || bare.startsWith("www.") || (bare.startsWith("/") && bare.length > 1 && bare.indexOf("/", 1) > 0) || FILE_END.test(bare);
}

/** A text without its links, paths, file names and the brackets they leave empty. Linear: one pass over the words. */
function withoutReferences(text) {
  const words = text.split(/\s+/).filter((word) => word && !isReference(word));
  return words.join(" ").replace(/\(\s*[,;:]?\s*\)/g, "").replace(/\s+([.,;:!?])/g, "$1").trim();
}

/** The lines of an answer as they are read: a quote without its ">", a table row as its cells, a rule of a table not at all. */
function readableLines(answer) {
  // A Markdown escape (a backslash before "Dosis: 5 ml"'s colon) is the character behind it.
  return String(answer ?? "").replace(/\\([^\p{L}\p{N}\s])/gu, "$1").split("\n").map((line) => {
    let start = 0;
    while (start < line.length && (line[start] === " " || line[start] === ">")) start += 1;
    const quoted = line.slice(0, start).includes(">");
    const rest = quoted ? line.slice(start) : line;
    const trimmed = rest.trim();
    if (!trimmed.startsWith("|")) return rest;
    const cells = trimmed.split("|").map((cell) => cell.trim()).filter(Boolean);
    // "|---|:---:|": the rule under the head of a table.
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) return "";
    return `${cells.join(", ")}.`;
  }).join("\n");
}

/**
 * What of an answer is read aloud, paragraph by paragraph: the text of its paragraphs, headings, list items, quotes
 * and table rows, without code, links, paths, file names, the sources line and Arviro's notes.
 */
export function speakableParts(answer) {
  const parts = [];
  for (const block of parseMarkdown(readableLines(answer))) {
    if (block.type === "pre") continue;
    const texts = block.type === "ul" || block.type === "ol" ? block.items.map(inlineText) : [inlineText(block.children)];
    for (const text of texts) {
      const trimmed = text.trim();
      if (!trimmed || ARVIRO_NOTES.some((note) => trimmed.startsWith(note))) continue;
      // The sources line ends at its first full stop; what follows on the same line is read ("Bron: offline. Geef …").
      let kept = trimmed;
      if (SOURCES_LINE.test(kept)) {
        const end = kept.indexOf(". ");
        if (end < 0) continue;
        kept = kept.slice(end + 2).trim();
      }
      const spoken = withoutReferences(kept);
      // What is left of a line of references ("Source: manuals/first-aid.md", "See https://…") says nothing aloud.
      const shortened = spoken !== kept && (spoken.split(" ").length < 3 || spoken.endsWith(":"));
      if (!shortened && /[\p{L}\p{N}]/u.test(spoken)) parts.push(spoken);
    }
  }
  return parts;
}

// Scripts that tell the language of a paragraph by themselves.
const SCRIPTS = [
  { test: /[\u3040-\u30ff]/gu, lang: ["ja"] },
  { test: /[\uac00-\ud7af]/gu, lang: ["ko"] },
  { test: /\p{Script=Han}/gu, lang: ["zh"] },
  { test: /\p{Script=Cyrillic}/gu, lang: null },
  { test: /\p{Script=Greek}/gu, lang: ["el"] },
  { test: /\p{Script=Arabic}/gu, lang: "arabic" },
  { test: /\p{Script=Hebrew}/gu, lang: ["he"] },
  { test: /\p{Script=Thai}/gu, lang: ["th"] },
  { test: /\p{Script=Devanagari}/gu, lang: ["hi"] },
  { test: /\p{Script=Ethiopic}/gu, lang: ["ti", "am"] },
];
// Letters of the Arabic script that Persian writes and Arabic does not.
const PERSIAN = /[پچژگکی]/u;
const LATIN = /\p{Script=Latin}/gu;
// Letters that only Ukrainian or only Russian writes; a short text has neither, and is read in either voice.
const UKRAINIAN = /[іїєґІЇЄҐ]/u;
const RUSSIAN = /[ыэъёЫЭЪЁ]/u;

// The small words of the languages written in the Latin script that a translation is asked for most, and letters
// that only some of them write: enough to tell a Spanish line from a Dutch one, for a paragraph of a few words.
const SMALL_WORDS = {
  nl: "de het een en van ik je niet is dat op te zijn met voor waar hoe wat er naar bij ook maar dit deze of per in over tot als om uur dag keer geen meer stuks",
  en: "the and of to is in that it you for are with what where how this not be on your can",
  de: "der die das und ist nicht ich du sie ein eine wo wie was mit für auf zu den dem bitte",
  fr: "le la les et est une un des du que qui pas où je vous il dans pour avec ce votre",
  es: "el la los las y es un una que no dónde donde está por para con en mi más usted hay",
  it: "il lo gli e è un una che di non dove come per con sono questo",
  pt: "o os as e é um uma que de não onde como para com está você",
};
const WORDS = Object.fromEntries(Object.entries(SMALL_WORDS).map(([lang, words]) => [lang, new Set(words.split(" "))]));
// French words that are cut off before a vowel: they count only with their apostrophe ("l'eau", "qu'il"), not in
// "1 l p/d" (litres per person per day).
const ELIDED = new Set(["l", "d", "qu", "j", "n", "c"]);
// Letters that only one of these languages writes count twice; those that Dutch writes too ("coördinaten", "à 2
// per keer") count once.
const LETTERS = [
  { letters: "ñ¿¡", lang: "es", weight: 2 }, { letters: "ß", lang: "de", weight: 2 }, { letters: "ãõ", lang: "pt", weight: 2 },
  { letters: "äöü", lang: "de", weight: 1 }, { letters: "çèêàâœ", lang: "fr", weight: 1 }, { letters: "ìò", lang: "it", weight: 1 },
];
// A paragraph is read in another language than that of its answer only when its small words say so clearly.
const MARGIN = 2;

/** How much a text looks like each language: each different small word once, and the letters only some write. */
function latinScores(text) {
  const scores = Object.fromEntries(Object.keys(WORDS).map((lang) => [lang, 0]));
  const lower = String(text).toLowerCase();
  const words = new Set();
  for (const [, word, apostrophe] of lower.matchAll(/(\p{L}+)(['’]?)/gu)) {
    if (ELIDED.has(word)) { if (apostrophe) words.add(`${word}'`); } else words.add(word);
  }
  for (const word of words) {
    if (word.endsWith("'")) { scores.fr += 1; continue; }
    for (const lang of Object.keys(WORDS)) if (WORDS[lang].has(word)) scores[lang] += 1;
  }
  for (const { letters, lang, weight } of LETTERS) for (const letter of letters) if (lower.includes(letter)) scores[lang] += weight;
  return scores;
}

/** The language of a text in the Latin script, by its small words, or null when they do not tell it from `base`. */
function latinLanguage(text, base) {
  const scores = latinScores(text);
  const [best, score] = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  const own = scores[String(base).toLowerCase().split("-")[0]] ?? 0;
  return score >= 2 && score >= own + MARGIN ? best : null;
}

/**
 * The language of an answer in the Latin script as a whole: its paragraphs together, so that a row of a table with
 * "per" or "of" in it is read in the language of the answer around it. Null when the small words do not tell it
 * from the reader's language.
 */
export function answerLanguage(parts, fallback) {
  const latin = parts.filter((part) => !SCRIPTS.some(({ test }) => (String(part).match(test) || []).length > 0));
  return latin.length ? latinLanguage(latin.join("\n"), fallback) : null;
}

/**
 * The languages to read a paragraph in, the best first: by its script where that tells (Cyrillic as Ukrainian or
 * Russian by the letters only one of them writes), by its small words for the Latin script, else `base` (the
 * language of the answer, answerLanguage) and `fallback` (the reader's language).
 */
export function languagesOf(text, fallback, base = fallback) {
  const value = String(text);
  const latin = (value.match(LATIN) || []).length;
  for (const { test, lang } of SCRIPTS) {
    const count = (value.match(test) || []).length;
    // A word or two in another script in a Latin paragraph ("the word хліб") does not make it that language;
    // a transcription in Latin letters behind a line in another script does not take it away.
    if (count === 0 || count < latin / 3) continue;
    if (lang === "arabic") return PERSIAN.test(value) ? ["fa", "ar"] : ["ar", "fa"];
    if (lang) return lang;
    return UKRAINIAN.test(value) ? ["uk", "ru"] : RUSSIAN.test(value) ? ["ru", "uk"] : ["uk", "ru"];
  }
  const found = latinLanguage(value, base || fallback);
  return [...new Set([found, base, fallback].filter(Boolean))];
}

/** The language a paragraph is read in, when the device has a voice for each. */
export const languageOf = (text, fallback, base) => languagesOf(text, fallback, base)[0];

/** The voice of the device for a language ("uk", "nl-NL"): one the device runs itself, of the region asked for first. */
export function voiceFor(voices, lang) {
  const wanted = String(lang || "").toLowerCase();
  const base = wanted.split("-")[0];
  const tag = (voice) => String(voice.lang || "").toLowerCase().replace("_", "-");
  const local = voices.filter((voice) => voice.localService && tag(voice).split("-")[0] === base);
  // The language with its region as asked first ("nl-NL" before "nl-BE"), then the device's default voice.
  const rank = (voice) => (tag(voice) === wanted ? 2 : 0) + (voice.default ? 1 : 0);
  return local.sort((a, b) => rank(b) - rank(a))[0] || null;
}

/**
 * The reader of a page: one answer at a time. `speak(answer, onDone, { lang })` reads it, paragraph by paragraph in the
 * voice of its language (`lang`: the language the answer is in, as a translation says it), and returns { started,
 * missing }: whether anything is read, and the languages the device has no voice for (a paragraph in one of them is
 * left out); `stop()` ends it.
 */
export function createReader({ synth = globalThis.speechSynthesis, Utterance = globalThis.SpeechSynthesisUtterance, language = globalThis.navigator?.language || "en" } = {}) {
  let done = null;
  const available = Boolean(synth && Utterance);
  // Some browsers load their voices only when first asked.
  if (available) synth.getVoices();
  const stop = () => {
    const finished = done;
    done = null;
    if (available) synth.cancel();
    finished?.();
  };
  return {
    available,
    stop,
    get speaking() { return Boolean(done); },
    speak(answer, onDone = () => {}, { lang = null } = {}) {
      stop();
      if (!available) return { started: false, missing: [] };
      const voices = synth.getVoices();
      const parts = speakableParts(answer);
      const base = lang || answerLanguage(parts, language) || language;
      const own = String(language).toLowerCase().split("-")[0];
      const missing = new Set();
      const lines = parts.map((text) => {
        const wanted = languagesOf(text, language, base);
        const voice = wanted.map((code) => voiceFor(voices, code)).find(Boolean);
        // A paragraph in another language that only the reader's own voice could read is not read (a Dutch voice
        // reading Somali or Tigrinya helps no one), and the line under the button names its language.
        const first = String(wanted[0]).toLowerCase().split("-")[0];
        const used = voice ? String(voice.lang).toLowerCase().replace("_", "-").split("-")[0] : null;
        if (first !== own && (!voice || used === own)) {
          missing.add(first);
          return null;
        }
        return voice ? { text, voice } : null;
      }).filter(Boolean);
      if (!lines.length) return { started: false, missing: [...missing] };
      done = onDone;
      lines.forEach((line, index) => {
        const utterance = new Utterance(line.text);
        utterance.voice = line.voice;
        utterance.lang = line.voice.lang;
        if (index === lines.length - 1) utterance.onend = () => { if (done === onDone) { done = null; onDone(); } };
        utterance.onerror = () => { if (done === onDone) stop(); };
        synth.speak(utterance);
      });
      return { started: true, missing: [...missing] };
    },
  };
}
