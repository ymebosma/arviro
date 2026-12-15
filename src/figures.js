// Figures in an answer that no lookup showed: a number the model gives while no search result, no document it read
// and nothing said in the conversation holds that number. It is a number from the model's memory, or one it worked
// out itself. The comparison is on the digits alone, so "1.248", "1 248" and "1,248" are one number and "45.0" is
// "45"; a rounded number ("about 1200" for 1248) counts as not shown. That makes this a count to compare versions
// and models with (`arviro eval`) and a hint for the model's own check, not a verdict for the reader.
// Everything is one pass over the characters, so linear in the length of the text.

// A space between groups of three digits ("1 248"), also the narrow and the non-breaking ones, and the apostrophe.
const GROUP_SPACES = "    '";
// A list of figures for a note or a report is cut here.
const MAX_FIGURES = 8;
// The unit behind a number, for the reader of the report: at most this many characters of one word.
const UNIT_CHARS = 12;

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

/** The forms a number is compared by: its digits, and its digits without a last group of zeros ("45.0", "45,00"). */
function keys(groups) {
  const forms = [groups.join("")];
  let kept = groups;
  while (kept.length > 1 && !kept.at(-1).replaceAll("0", "")) {
    kept = kept.slice(0, -1);
    forms.push(kept.join(""));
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
 * ("55 liter"), every number once. Not counted: a single digit, the number of a list item, and a number inside a
 * name, a path or a link (a word with a letter before the number: "manual-2021.pdf", "M8", "ISO-9001").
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
  for (const number of numbers(text)) {
    for (; cursor < number.at; cursor += 1) {
      const char = text[cursor];
      if (char === "\n") lineIsBare = true;
      else if (!isSpace(char) && !"*>#-".includes(char)) lineIsBare = false;
      if (isSpace(char)) letterInWord = false;
      else if (isLetter(char)) letterInWord = true;
    }
    const named = letterInWord;
    const opensLine = lineIsBare;
    // The number itself is part of its word and of its line.
    cursor = number.end;
    lineIsBare = false;
    if (named) continue;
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
