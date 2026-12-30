// Reading an answer aloud with the voices of the device (the browser's speechSynthesis): nothing goes to the server.
// Only a voice that the device runs itself (localService) is used; a voice that a browser runs on a server of its
// maker would send the text off the device, which does not fit an offline library.
import { parseMarkdown } from "./markdown.js";

// A path or a link is read as nothing: "manuals/first-aid.md", "/kiwix/content/…", "https://…".
const FILE_END = /\.(?:md|txt|pdf|html?|docx?|odt|epub|csv|json|zim|pbf)$/i;
// The line that names the sources is for the reader's eyes, in the languages of the page.
const SOURCES_LINE = /^(?:bron|bronnen|source|sources|quelle|quellen|référence|références|fuente|fuentes)\s?:/i;
// Notes of Arviro in an answer ("[The answer was cut off …]") are for the reader's eyes.
const NOTE_START = "[";

/** The plain text of an inline Markdown tree. */
function inlineText(parts) {
  return parts.map((part) => (typeof part === "string" ? part : part.type === "br" ? " " : inlineText(part.children))).join("");
}

const OPENING = "(\"'`[";
const CLOSING = ")\"'`].,;:!?";

/** Whether a word is a path, a link or a file name. */
function isReference(word) {
  let start = 0;
  let end = word.length;
  while (start < end && OPENING.includes(word[start])) start += 1;
  while (end > start && CLOSING.includes(word[end - 1])) end -= 1;
  const bare = word.slice(start, end);
  return bare.includes("://") || (bare.includes("/") && bare.length > 1) || FILE_END.test(bare);
}

/** A text without its paths, links, file names and the brackets they leave empty. Linear: one pass over the words. */
function withoutReferences(text) {
  const words = text.split(/\s+/).filter((word) => word && !isReference(word));
  return words.join(" ").replace(/\(\s*[,;:]?\s*\)/g, "").replace(/\s+([.,;:!?])/g, "$1").trim();
}

/**
 * What of an answer is read aloud, paragraph by paragraph: the text of its paragraphs, headings and list items,
 * without code, paths, links, file names and Arviro's notes in square brackets.
 */
export function speakableParts(answer) {
  const parts = [];
  for (const block of parseMarkdown(String(answer ?? ""))) {
    if (block.type === "pre") continue;
    const texts = block.type === "ul" || block.type === "ol" ? block.items.map(inlineText) : [inlineText(block.children)];
    for (const text of texts) {
      const trimmed = text.trim();
      if (!trimmed || (trimmed.startsWith(NOTE_START) && trimmed.endsWith("]")) || SOURCES_LINE.test(trimmed)) continue;
      const spoken = withoutReferences(trimmed);
      // What is left of a line of references ("Source: manuals/first-aid.md", "See https://…") says nothing aloud.
      const shortened = spoken !== trimmed && (spoken.split(" ").length < 3 || spoken.endsWith(":"));
      if (!shortened && /[\p{L}\p{N}]/u.test(spoken)) parts.push(spoken);
    }
  }
  return parts;
}

// Scripts that tell the language of a paragraph by themselves; a text in the Latin script is read in the reader's
// language, since Dutch and Spanish cannot be told apart by their letters.
const SCRIPTS = [
  { test: /[\u3040-\u30ff]/u, lang: "ja" },
  { test: /[\uac00-\ud7af]/u, lang: "ko" },
  { test: /\p{Script=Han}/u, lang: "zh" },
  { test: /[іїєґІЇЄҐ]/u, lang: "uk" },
  { test: /\p{Script=Cyrillic}/u, lang: "ru" },
  { test: /\p{Script=Greek}/u, lang: "el" },
  { test: /\p{Script=Arabic}/u, lang: "ar" },
  { test: /\p{Script=Hebrew}/u, lang: "he" },
  { test: /\p{Script=Thai}/u, lang: "th" },
  { test: /\p{Script=Devanagari}/u, lang: "hi" },
];
const LATIN = /\p{Script=Latin}/gu;

/** The language to read a paragraph in: by its script where that tells, else `fallback` (the reader's language). */
export function languageOf(text, fallback) {
  const latin = (String(text).match(LATIN) || []).length;
  for (const { test, lang } of SCRIPTS) {
    const global = new RegExp(test.source, "gu");
    const count = (String(text).match(global) || []).length;
    // A word or two in another script in a Latin paragraph ("the word хліб") does not make it that language.
    if (count > 0 && count >= latin / 2) return lang;
  }
  return fallback;
}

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
 * The reader of a page: one answer at a time. `speak(answer, onDone)` reads it, paragraph by paragraph in the voice
 * of its language, and returns false when the device has no voice for any of it; `stop()` ends it.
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
    speak(answer, onDone = () => {}) {
      stop();
      if (!available) return false;
      const voices = synth.getVoices();
      const lines = speakableParts(answer).map((text) => {
        const voice = voiceFor(voices, languageOf(text, language));
        return voice ? { text, voice } : null;
      }).filter(Boolean);
      if (!lines.length) return false;
      done = onDone;
      lines.forEach((line, index) => {
        const utterance = new Utterance(line.text);
        utterance.voice = line.voice;
        utterance.lang = line.voice.lang;
        if (index === lines.length - 1) utterance.onend = () => { if (done === onDone) { done = null; onDone(); } };
        utterance.onerror = () => { if (done === onDone) stop(); };
        synth.speak(utterance);
      });
      return true;
    },
  };
}
