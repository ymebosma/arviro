// Text helpers shared by the indexer and the search code.
// Everything here runs on document content, so it must stay fast on any input:
// no pattern may backtrack over an unbounded part of the text.

const STOPWORDS_NL = "aan als bij dat de den der die dit een en er het heb hebt hebben hoe ik in is je kan kun maar met naar niet of om op te tot van voor wat welke wie waarom waar wanneer we wordt worden zijn zich ook mijn onze deze door over onder uit via alle alles goed maak maken handleiding handleidingen veilig veilige informatie geef toont toon zoek vinden vind graag";
const STOPWORDS_EN = "a an and are at be by can could do does for from give have how i in is it me my of on or our please show tell that the their this to we what when where which who why will with you your about find search information guide";
const MAX_LINE_CHARS = 1600;

export const STOPWORDS = new Set(`${STOPWORDS_NL} ${STOPWORDS_EN}`.split(/\s+/));

/** An error caused by the caller's input; its message is safe and useful to show to the model. */
const LANGUAGE_NAMES = { en: "English", nl: "Dutch", de: "German", fr: "French", es: "Spanish", it: "Italian", pt: "Portuguese", ar: "Arabic", zh: "Chinese", ru: "Russian", ja: "Japanese", tr: "Turkish", pl: "Polish", sv: "Swedish", da: "Danish", nb: "Norwegian", fi: "Finnish", id: "Indonesian", hi: "Hindi", uk: "Ukrainian" };

const DUTCH_WORDS = new Set(["de", "het", "een", "van", "bij", "zijn", "wat", "hoe", "niet", "met", "voor", "op", "en", "te", "ook", "naar", "om", "dat", "die", "wordt", "welke", "waar", "wanneer", "ik", "je", "mijn", "kan", "moet", "als", "over", "door", "uit", "naar", "nog", "wel", "geen"]);
const ENGLISH_WORDS = new Set(["the", "of", "and", "to", "in", "is", "a", "an", "for", "with", "what", "how", "are", "on", "that", "this", "by", "from", "can", "should", "my", "when", "where", "which", "do", "does", "not", "or", "be", "it"]);

/** A rough guess of the language of a short text, "nl" or "en", by its function words; null when it cannot tell. */
export function guessLanguage(text) {
  let dutch = 0;
  let english = 0;
  for (const word of String(text).toLowerCase().split(/[^\p{L}']+/u)) {
    if (DUTCH_WORDS.has(word)) dutch += 1;
    else if (ENGLISH_WORDS.has(word)) english += 1;
  }
  if (dutch >= 2 && dutch > english) return "nl";
  if (english >= 2 && english > dutch) return "en";
  return null;
}

/** The English name of a language code ("en" is "English"); an unknown code is given as it is. */
export function languageName(code) {
  return LANGUAGE_NAMES[String(code || "").toLowerCase()] || String(code || "");
}

export class UserInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "UserInputError";
  }
}

/** A problem on the server side (a missing program, an unavailable folder) with a message that is safe to show. */
export class ServiceError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "ServiceError";
  }
}

/** Lowercase A-Z only, so that positions in the result match positions in the input. */
export function asciiLower(text) {
  return String(text).replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** Lowercase, strip diacritics and punctuation, collapse whitespace. */
export function normalizeComparable(value) {
  return String(value || "")
    .toLocaleLowerCase("nl")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// A value written as one word, "2000mAh" or "230V": digits, then a unit of at most this many letters.
const UNIT_LETTERS = 10;
const isDigitChar = (char) => char >= "0" && char <= "9";
const isLetterChar = (char) => Boolean(char) && char.toLowerCase() !== char.toUpperCase();

/** A word of digits and then letters as [digits, letters], or null: "2000mah" is ["2000", "mah"]. */
function valueParts(word) {
  let split = 0;
  while (split < word.length && isDigitChar(word[split])) split += 1;
  if (split === 0 || split === word.length || word.length - split > UNIT_LETTERS) return null;
  for (let at = split; at < word.length; at += 1) if (!isLetterChar(word[at])) return null;
  return [word.slice(0, split), word.slice(split)];
}

/**
 * Distinct search tokens of a question, without stopwords (at most 12). A value written as one word also gives its
 * number and its unit, so that "2000mAh" finds a page that writes "2000 mAh".
 */
export function tokensFor(query) {
  const words = String(query || "").toLocaleLowerCase("nl").normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) || [];
  const tokens = words.flatMap((word) => [word, ...(valueParts(word) || [])]);
  return [...new Set(tokens)].filter((token) => token.length >= 2 && !STOPWORDS.has(token)).slice(0, 12);
}

// The words added to a passage for the full-text index are at most this many.
const MAX_VALUE_WORDS = 200;

/**
 * What the full-text index holds of a passage: its text, and behind it the unit of every value that is written as
 * one word. The index finds words by their beginning, so "2000mAh" was found by "2000" and not by "mAh"; with
 * "mAh" behind the text it is. A unit of one letter ("12V") is left: a search word has two letters or more.
 * One pass over the characters, so linear.
 */
export function searchableText(text) {
  const value = String(text ?? "");
  const added = new Set();
  let at = 0;
  while (at < value.length && added.size < MAX_VALUE_WORDS) {
    if (!isDigitChar(value[at])) {
      at += 1;
      continue;
    }
    // The whole word of letters and digits that begins here, when a word does begin here.
    const begins = at === 0 || (!isDigitChar(value[at - 1]) && !isLetterChar(value[at - 1]));
    let end = at;
    while (end < value.length && (isDigitChar(value[end]) || isLetterChar(value[end]))) end += 1;
    if (begins) {
      const parts = valueParts(value.slice(at, end));
      if (parts && parts[1].length >= 2) added.add(parts[1]);
    }
    at = end;
  }
  return added.size ? `${value}\n${[...added].join(" ")}` : value;
}

/** FTS5 query matching any of these tokens as a prefix, or null when there are none. */
export function ftsQueryOf(tokens) {
  return tokens.length ? tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" OR ") : null;
}

/** FTS5 query matching any token as a prefix, or null when the question has no usable words. */
export function ftsQuery(query) {
  return ftsQueryOf(tokensFor(query));
}

function codePoint(code, original) {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : original;
}

export function decodeEntities(input) {
  return String(input)
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&#(\d{1,8});/g, (match, digits) => codePoint(Number(digits), match))
    .replace(/&#x([0-9a-f]{1,6});/gi, (match, hex) => codePoint(Number.parseInt(hex, 16), match))
    .replace(/&amp;/gi, "&");
}

/** Text between `<name ...>` and `</name>`, or null. Used instead of a regular expression to stay linear. */
export function elementText(html, name) {
  const lower = asciiLower(html);
  let start = lower.indexOf(`<${name}`);
  while (start >= 0 && /[a-z0-9]/.test(lower[start + name.length + 1] || "")) start = lower.indexOf(`<${name}`, start + 1);
  if (start < 0) return null;
  const open = lower.indexOf(">", start);
  if (open < 0) return null;
  const end = lower.indexOf(`</${name}`, open);
  return html.slice(open + 1, end < 0 ? html.length : end);
}

/** Remove every `<name ...> ... </name>` block; an unclosed block is removed up to the end. */
function removeElements(html, name) {
  const lower = asciiLower(html);
  const open = `<${name}`;
  const close = `</${name}`;
  let result = "";
  let position = 0;
  while (position < html.length) {
    let start = lower.indexOf(open, position);
    while (start >= 0 && /[a-z0-9]/.test(lower[start + open.length] || "")) start = lower.indexOf(open, start + 1);
    if (start < 0) return result + html.slice(position);
    result += `${html.slice(position, start)} `;
    const end = lower.indexOf(close, start);
    if (end < 0) return result;
    const after = lower.indexOf(">", end);
    position = after < 0 ? html.length : after + 1;
  }
  return result;
}

/** Plain text of an HTML document. Block elements start a new line. */
export function htmlToText(input) {
  const withoutCode = removeElements(removeElements(String(input), "script"), "style");
  return decodeEntities(withoutCode
    .replace(/<\/?(?:p|div|section|article|main|header|footer|h[1-6]|li|tr|table|br|hr)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]*>/g, " "))
    .replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n");
}

export function stripTags(value) {
  return htmlToText(value).replace(/\s+/g, " ").trim();
}

/** Remove the padding that layout-preserving PDF extraction leaves: trailing spaces and long runs of spaces. */
export function squeezeSpaces(text) {
  // Long runs are shortened first, which keeps the end-of-line pattern fast on any input.
  return String(text).replace(/[ \t]{3,}/g, "  ").replace(/[ \t]+$/gm, "");
}

/** Title of a text document: its first Markdown heading, else the file name. */
export function titleFromText(fileName, text) {
  const heading = text.match(/^[ \t]*#[ \t]+(.+)$/m)?.[1]?.trim();
  const base = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
  return (heading || base.replace(/[-_]+/g, " ")).slice(0, 240);
}

// The size of a passage unless the owner sets another (search.passageChars).
export const DEFAULT_PASSAGE_CHARS = 1500;

/** Split text into overlapping passages of roughly `maxChars`, keeping line numbers. */
export function chunksFromLines(text, maxChars = DEFAULT_PASSAGE_CHARS, overlapLines = 3) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const chunks = [];
  let start = 0;
  while (start < lines.length) {
    while (start < lines.length && !lines[start].trim()) start += 1;
    if (start >= lines.length) break;
    let end = start;
    let size = 0;
    while (end < lines.length && (size < maxChars || end === start)) {
      size += lines[end].length + 1;
      end += 1;
      if (size >= maxChars && !lines[end - 1]?.trim()) break;
    }
    const content = lines.slice(start, end).join("\n").trim();
    if (content.length >= 30) chunks.push({ content, lineStart: start + 1, lineEnd: end });
    if (end >= lines.length) break; // the overlap must not produce extra passages of only the last lines
    start = Math.max(start + 1, end - overlapLines);
  }
  return chunks;
}

/** Passages per page, for text whose pages are separated by form feeds (pdftotext output). */
export function chunksFromPages(text, maxChars = DEFAULT_PASSAGE_CHARS) {
  const result = [];
  for (const [pageIndex, pageText] of text.split("\f").entries()) {
    for (const chunk of chunksFromLines(pageText, maxChars)) result.push({ ...chunk, page: pageIndex + 1, lineStart: null, lineEnd: null });
  }
  return result;
}

/**
 * The subject of a "who is X?" style question, or of a bare proper name.
 * Returns null for ordinary questions.
 */
export function extractEntityLookup(query) {
  const value = String(query || "").trim();
  const patterns = [
    /^(?:ken(?:t|nen)?\s+(?:je|jij|u)|wie\s+is|wat\s+weet\s+(?:je|jij|u)\s+over|vertel(?:\s+(?:me|mij))?\s+(?:iets\s+)?over)\s+(.+?)\s*[?!.]*$/iu,
    /^(?:who\s+is|do\s+you\s+know|what\s+do\s+you\s+know\s+about|tell\s+me\s+about)\s+(.+?)\s*[?!.]*$/iu,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (!match) continue;
    const subject = match[1].replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
    const words = subject.match(/[\p{L}\p{N}'’-]+/gu) || [];
    if (subject.length >= 2 && subject.length <= 120 && words.length <= 10) return subject;
  }
  const bareName = value.replace(/[?!.]+$/g, "").trim();
  if (/^\p{Lu}[\p{L}\p{M}'’-]{1,}(?:\s+\p{Lu}[\p{L}\p{M}'’-]{1,}){1,5}$/u.test(bareName)) return bareName;
  return null;
}

// A word boundary that also works for letters outside ASCII, which \b does not.
const WORD_START = "(?<![\\p{L}\\p{M}\\p{N}])";

/** Capitalised words of three or more letters ("België", "Kobel"). */
export function properNames(query) {
  return String(query || "").match(new RegExp(`${WORD_START}\\p{Lu}[\\p{L}\\p{M}'’-]{2,}`, "gu")) || [];
}

/** Runs of capitalised words ("Gregor Kobel"), longest first. */
export function properNamePhrases(query) {
  const pattern = new RegExp(`${WORD_START}\\p{Lu}[\\p{L}\\p{M}'’-]{1,}(?:\\s+\\p{Lu}[\\p{L}\\p{M}'’-]{1,})+`, "gu");
  const matches = String(query || "").match(pattern) || [];
  return [...new Set(matches.map((value) => value.trim()))].sort((a, b) => b.length - a.length);
}

export function levenshtein(left, right) {
  const a = [...normalizeComparable(left)];
  const b = [...normalizeComparable(right)];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/** One numbered output line; a very long line is cut, and says so. */
export function numberedRow(label, line) {
  if (line.length <= MAX_LINE_CHARS) return `${label}: ${line}`;
  return `${label}: ${line.slice(0, MAX_LINE_CHARS)} [line cut, ${line.length - MAX_LINE_CHARS} more characters]`;
}

/**
 * Number the lines from `offset` on, stopping at `limit` lines or `maxChars` characters.
 * @returns {{ rows: string[], first: number, last: number, next: number|null }}  `next` is the offset to continue from
 */
export function numberedLines(lines, offset, limit, maxChars) {
  const rows = [];
  let used = 0;
  let index = offset - 1;
  const end = Math.min(lines.length, offset - 1 + limit);
  for (; index < end; index += 1) {
    const row = numberedRow(index + 1, lines[index]);
    if (rows.length && used + row.length > maxChars) break;
    rows.push(row);
    used += row.length + 1;
  }
  return { rows, first: Math.min(offset, lines.length), last: index, next: index < lines.length ? index + 1 : null };
}

/** Validate a relative folder filter. Returns "" for no filter; throws on unsafe input. */
export function normalizePathPrefix(value) {
  const prefix = String(value || "").trim().replace(/^\/+|\/+$/gu, "");
  if (!prefix) return "";
  // The value is only compared with the paths in the index, never opened; a document's path from a search result
  // can hold any character a file name can, so only what no path in the index has is refused.
  if (prefix.length > 240 || prefix.includes("..") || /[\u0000-\u001f\u007f\\]/u.test(prefix)) {
    throw new UserInputError("Invalid pathPrefix: use a folder or the path of a document from a search result, without \"..\".");
  }
  return prefix;
}

// A model's answer that keeps repeating one short piece ("你好你好你好…", "and the and the …") until its room is used
// up: a piece of at most this many characters, this many times in a row. A piece without a letter or a digit is a
// table rule, a dotted line or a row of marks, and one inside a code block can be the code; neither counts.
const REPEAT_UNIT_CHARS = 20;
const REPEAT_TIMES = 30;
const HAS_WORD_CHARACTER = /[\p{L}\p{N}]/u;

/**
 * Watches streamed text for a repetition. `push(text)` adds the next part and returns the repeated piece once the
 * text ends with it REPEAT_TIMES times in a row, else null; `after` then says how much of that part came after the
 * point where it was found, so the text can be cut there and end with the piece. Constant work per character: for each length of a piece,
 * the number of characters in a row that equal the one that many characters before them.
 */
export function createRepeatWatch({ unitChars = REPEAT_UNIT_CHARS, times = REPEAT_TIMES } = {}) {
  const recent = [];
  const runs = new Array(unitChars + 1).fill(0);
  let backticks = 0;
  let inCode = false;
  let after = 0;
  return {
    /** Of the text of the last push that found a repetition: how much came after it (UTF-16 code units). */
    get after() { return after; },
    push(text) {
      const part = String(text ?? "");
      let used = 0;
      for (const character of part) {
        used += character.length;
        backticks = character === "`" ? backticks + 1 : 0;
        if (backticks === 3) inCode = !inCode;
        recent.push(character);
        if (recent.length > unitChars + 1) recent.shift();
        const at = recent.length - 1;
        for (let length = 1; length <= unitChars; length += 1) {
          runs[length] = at >= length && recent[at - length] === character ? runs[length] + 1 : 0;
          if (inCode || runs[length] < length * (times - 1)) continue;
          const unit = recent.slice(at - length + 1).join("");
          if (HAS_WORD_CHARACTER.test(unit)) {
            after = part.length - used;
            return unit;
          }
        }
      }
      return null;
    },
  };
}

/**
 * The text without the repetition it ends with: the copies of `unit` (as `createRepeatWatch` gave it, so the text ends
 * with it), and the end of one more copy where the repetition began in the middle of the piece.
 */
export function withoutRepeat(text, unit) {
  let end = text.length;
  while (end >= unit.length && text.startsWith(unit, end - unit.length)) end -= unit.length;
  for (let length = unit.length - 1; length > 0; length -= 1) {
    if (end >= length && text.startsWith(unit.slice(unit.length - length), end - length)) { end -= length; break; }
  }
  return text.slice(0, end).trimEnd();
}
