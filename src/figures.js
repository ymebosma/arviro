// Figures in an answer that no lookup showed: a number the model gives while no search result, no document it read
// and nothing said in the conversation holds that number. It is a number from the model's memory, or one it worked
// out itself. The comparison is on the digits alone, so "1.248", "1 248" and "1,248" are one number, "45.0" is
// "45" and "409,50" is "409.5"; a rounded number ("about 1200" for 1248) counts as not shown. That makes this a count to compare versions
// and models with (`arviro eval`) and a hint for the model's own check, not a verdict for the reader.
// Everything is one pass over the characters, so linear in the length of the text.

// A space between groups of three digits ("1 248"), also the narrow and the non-breaking ones, and the apostrophe.
const GROUP_SPACES = "    '";
// A list of figures for a note or a report is cut here.
const MAX_FIGURES = 8;
// The unit behind a number, for the reader of the report: at most this many characters of one word.
const UNIT_CHARS = 12;

// A page or line number in a citation is a place, not a figure: the words that open one in English, Dutch, German
// and French, the words that join two of them, and the characters that end it. A word longer than this is neither.
const POINTER_WORDS = new Set(["p", "pp", "pg", "page", "pages", "pagina", "paginas", "blz", "bladzijde", "bladzijden", "s", "seite", "seiten", "line", "lines", "regel", "regels", "zeile", "zeilen", "ligne", "lignes", "offset"]);
const POINTER_JOINERS = new Set(["and", "en", "und", "et", "to", "tot", "bis", "a", "t", "m", "or", "of", "oder", "ou"]);
const POINTER_ENDS = ";)\n!?";
const POINTER_ENDS_AFTER = ":([";
// What can stand right before a word of its own, besides white space. Not an apostrophe: "FEMA's".
// A hyphen is one of them: "PDF-pagina 496", "PDF-p. 244".
const POINTER_OPENS = "([{,;:/*_`\"“„«-";
const POINTER_WORD_CHARS = 12;
// A word for a page also points as the end of a compound ("boekpagina's 51", "Buchseite 12"), in a word of at most
// this many letters. The words for a line do not: "deadline 45 days", "vuistregel 50 %".
const PAGE_ENDINGS = ["pagina", "paginas", "page", "pages", "seite", "seiten", "bladzijde", "bladzijden"];
const COMPOUND_CHARS = 30;
// A page of a website is no place in a document: "de homepage 2026".
const WEB_PAGES = new Set(["homepage", "homepages", "webpage", "webpages", "webseite", "webseiten", "webpagina", "webpaginas", "homepagina", "startpagina", "startseite", "landingpage"]);
// After a hyphen an abbreviation points to a page only with its full stop: "PDF-p. 244", not "type-p 230 V".
const ABBREVIATIONS = new Set(["p", "pp", "pg", "s"]);

const isDigit = (char) => char >= "0" && char <= "9";
const isLetter = (char) => Boolean(char) && char.toLowerCase() !== char.toUpperCase();
const isSpace = (char) => char === " " || char === "\t" || char === "\n" || char === "\r" || char === " " || char === " " || char === " ";

/**
 * The numbers of a text, in order: { at, end, groups } with the digit groups between separators
 * ("1.248,50" gives ["1", "248", "50"]).
 */
function numbers(text) {
  const found = [];
  let at = 0;
  while (at < text.length) {
    if (!isDigit(text[at])) {
      at += 1;
      continue;
    }
    const groups = [];
    let end = at;
    for (;;) {
      const start = end;
      while (end < text.length && isDigit(text[end])) end += 1;
      groups.push(text.slice(start, end));
      const separator = text[end];
      if ((separator === "." || separator === ",") && isDigit(text[end + 1])) {
        end += 1;
        continue;
      }
      // "1 248": a space only between groups of three digits, after a first group of at most three.
      const grouped = groups[0].length <= 3 && groups.slice(1).every((group) => group.length === 3);
      if (grouped && GROUP_SPACES.includes(separator) && isDigit(text[end + 1]) && isDigit(text[end + 2]) && isDigit(text[end + 3]) && !isDigit(text[end + 4])) {
        end += 1;
        continue;
      }
      break;
    }
    found.push({ at, end, groups });
    at = end;
  }
  return found;
}

/** Whether a word that says something stands right behind the number that ends at `end`: a unit, not a joining word. */
function hasOwnWordBehind(text, end) {
  let at = end;
  if (text[at] === " " || text[at] === "\u00a0") at += 1;
  if ("%°€$£".includes(text[at] || " ")) return true;
  let stop = at;
  while (stop < text.length && stop - at <= POINTER_WORD_CHARS && isLetter(text[stop])) stop += 1;
  if (stop === at) return false;
  const word = text.slice(at, stop).toLowerCase();
  return !POINTER_JOINERS.has(word) && !POINTER_WORDS.has(word);
}

/**
 * The forms a number is compared by: its digits, its digits without a last group of zeros ("45.0", "45,00"), and
 * without the zeros that end a last group of decimals ("409,50" is "409.5"). A last group of three digits keeps its
 * zeros, since it can be thousands: "1,250" is not "1.25".
 */
function keys(groups) {
  const forms = [groups.join("")];
  let kept = groups;
  while (kept.length > 1 && !kept.at(-1).replaceAll("0", "")) {
    kept = kept.slice(0, -1);
    forms.push(kept.join(""));
  }
  const last = kept.at(-1);
  if (kept.length > 1 && last.length !== 3 && last.endsWith("0")) {
    let end = last.length;
    while (last[end - 1] === "0") end -= 1;
    forms.push(kept.slice(0, -1).join("") + last.slice(0, end));
  }
  return forms;
}

/** Add the numbers of `text` to the set `known`: what a lookup showed, or what was said in the conversation. */
export function addNumbers(text, known) {
  for (const number of numbers(String(text ?? ""))) for (const key of keys(number.groups)) known.add(key);
  return known;
}

/**
 * The figures of `answer` that none of the sets in `known` holds, each as it is written with the word behind it
 * ("55 liter"), every number once. Not counted: a single digit, the number of a list item, a page or line number
 * in a citation ("pp. 242-243", "lines 10 and 19"), and a number inside a name, a path or a link (a word with a
 * letter before the number: "manual-2021.pdf", "M8", "ISO-9001").
 */
export function figuresWithoutSource(answer, known) {
  const text = String(answer ?? "");
  const sets = Array.isArray(known) ? known : [known];
  const figures = [];
  const seen = new Set();
  // While walking to each number: whether a letter stands before it in its word, and whether the line holds
  // anything but list and heading marks so far.
  let cursor = 0;
  let letterInWord = false;
  let lineIsBare = true;
  // Whether the numbers that follow point to a place in a document ("pp. 242-243", "lines 10 and 19"), how many
  // numbers the pointer has taken, and what stood between the last number and here: white space, a joining word.
  let pointer = false;
  let pointed = 0;
  let gapSpace = false;
  let gapJoiner = false;
  // Where the word that is being read began.
  let wordAt = -1;
  for (const number of numbers(text)) {
    for (; cursor < number.at; cursor += 1) {
      const char = text[cursor];
      if (char === "\n") lineIsBare = true;
      else if (!isSpace(char) && !"*>#-".includes(char)) lineIsBare = false;
      if (isSpace(char)) {
        letterInWord = false;
        gapSpace = true;
      } else if (isLetter(char)) letterInWord = true;
      if (isLetter(char)) {
        if (wordAt < 0) wordAt = cursor;
        continue;
      }
      if (wordAt >= 0) {
        // A word of its own: not the end of another one ("FEMA's", "auto's"). The one letter "s" is a page only
        // as an abbreviation ("S. 44").
        const before = text[wordAt - 1];
        const own = wordAt === 0 || isSpace(before) || POINTER_OPENS.includes(before);
        const word = cursor - wordAt <= COMPOUND_CHARS ? text.slice(wordAt, cursor).toLowerCase() : "";
        if (!own) {
          // The end of a word changes nothing: "pagina's 12".
        } else if ((POINTER_WORDS.has(word) && (char === "." || !(word === "s" || (before === "-" && ABBREVIATIONS.has(word)))))
          || (!WEB_PAGES.has(word) && PAGE_ENDINGS.some((ending) => word.length > ending.length && word.endsWith(ending)))) {
          pointer = true;
          pointed = 0;
        } else if (POINTER_JOINERS.has(word)) gapJoiner = true;
        // Any other word between two numbers ends the pointer.
        else pointer = false;
        wordAt = -1;
      }
      // So does the end of a sentence, a line or a bracket, and after a page number a colon or an opening bracket:
      // "(p. 44: 45 litres)", "p. 84 (55 W)".
      if (POINTER_ENDS.includes(char) || (pointed > 0 && POINTER_ENDS_AFTER.includes(char))
        || (char === "." && isDigit(text[cursor - 1]) && (cursor + 1 >= text.length || isSpace(text[cursor + 1])))) pointer = false;
    }
    const named = letterInWord;
    const opensLine = lineIsBare;
    // The number itself is part of its word and of its line.
    cursor = number.end;
    lineIsBare = false;
    wordAt = -1;
    if (named) continue;
    if (pointer) {
      // The first number after the word is the place. A further one belongs to it when it is joined closely
      // ("242-243", "2-19/2-20") or by a word ("10 and 19"); after a comma or a dash with a space, only when no
      // word of its own follows it: "pages 12, 14" against "page 12, 2000 mAh" and "p. 44 – 45 litres".
      const further = pointed > 0 && gapSpace && !gapJoiner;
      if (further && hasOwnWordBehind(text, number.end)) pointer = false;
      else {
        pointed += 1;
        gapSpace = false;
        gapJoiner = false;
        continue;
      }
    }
    gapSpace = false;
    gapJoiner = false;
    const digits = number.groups.join("");
    if (digits.length < 2) continue;
    // "12. Tighten the cap" and "12) ...": the number of a list item.
    const after = text[number.end];
    if (opensLine && number.groups.length === 1 && (after === "." || after === ")") && (number.end + 1 >= text.length || isSpace(text[number.end + 1]))) continue;
    const forms = keys(number.groups);
    if (forms.some((form) => sets.some((set) => set.has(form)))) continue;
    if (seen.has(forms.at(-1))) continue;
    seen.add(forms.at(-1));
    if (figures.length >= MAX_FIGURES) break;
    // The unit: the word right behind the number, with or without a space ("12V", "55 liter", "50 %").
    let unitStart = number.end;
    if (text[unitStart] === " " || text[unitStart] === " ") unitStart += 1;
    let unitEnd = unitStart;
    while (unitEnd < text.length && unitEnd - unitStart < UNIT_CHARS && (isLetter(text[unitEnd]) || "%°€$£/".includes(text[unitEnd]))) unitEnd += 1;
    while (unitEnd > unitStart && text[unitEnd - 1] === "/") unitEnd -= 1;
    figures.push(unitEnd > unitStart ? text.slice(number.at, unitEnd) : text.slice(number.at, number.end));
  }
  return figures;
}
