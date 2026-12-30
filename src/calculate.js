// The assistant's aids beyond the library: exact arithmetic, the time in a time zone, and the line with the date and
// time that the chat gives the model with every question. Nothing here reads a file or the network; the time zones are
// those Node knows itself (Intl), offline.
import { UserInputError } from "./text.js";

const MAX_EXPRESSION = 300;
const MAX_DEPTH = 40;
const FUNCTIONS = { sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil, ln: Math.log, log10: Math.log10 };
const CONSTANTS = { pi: Math.PI, e: Math.E };
const ADVICE = "Write numbers with + - * / ^ ( ), % for percent (15% * 80), and sqrt(), round(); for example (2.5 * 70) / 1000.";

/** The tokens of an expression: numbers, operators, brackets and names. One pass, so linear in its length. */
function tokenize(text) {
  const tokens = [];
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === " " || char === "\t") { at += 1; continue; }
    if ((char >= "0" && char <= "9") || ((char === "." || char === ",") && text[at + 1] >= "0" && text[at + 1] <= "9")) {
      let end = at;
      let separator = false;
      while (end < text.length) {
        const next = text[end];
        if (next >= "0" && next <= "9") end += 1;
        else if ((next === "." || next === ",") && !separator && text[end + 1] >= "0" && text[end + 1] <= "9") { separator = true; end += 1; }
        else break;
      }
      // "2,5" is two and a half, as Dutch writes it; a thousands separator is not read.
      tokens.push({ type: "number", value: Number(text.slice(at, end).replace(",", ".")) });
      at = end;
      continue;
    }
    if ((char >= "a" && char <= "z") || (char >= "A" && char <= "Z")) {
      let end = at;
      while (end < text.length && /[a-zA-Z0-9]/.test(text[end])) end += 1;
      tokens.push({ type: "name", value: text.slice(at, end).toLowerCase() });
      at = end;
      continue;
    }
    const operator = { "×": "*", "·": "*", "÷": "/", "−": "-", "**": "^" }[text.slice(at, at + 2) === "**" ? "**" : char] || char;
    if (!"+-*/^%()".includes(operator)) throw new UserInputError(`"${char}" cannot be calculated. ${ADVICE}`);
    tokens.push({ type: "operator", value: operator });
    at += text.slice(at, at + 2) === "**" ? 2 : 1;
  }
  return tokens;
}

/**
 * The value of an arithmetic expression, by its own small parser: no code is run. Precedence: brackets, functions,
 * a power (right to left), a sign, a percent after a number, then * and /, then + and -.
 */
export function calculate(expression) {
  const text = String(expression ?? "").trim();
  if (!text) throw new UserInputError(`Give an expression to calculate. ${ADVICE}`);
  if (text.length > MAX_EXPRESSION) throw new UserInputError(`The expression is too long (at most ${MAX_EXPRESSION} characters).`);
  const tokens = tokenize(text);
  let at = 0;
  let depth = 0;
  const peek = () => tokens[at];
  const isOperator = (value) => peek()?.type === "operator" && peek().value === value;
  const deeper = () => {
    depth += 1;
    if (depth > MAX_DEPTH) throw new UserInputError("The expression has too many brackets inside each other.");
  };

  function primary() {
    const token = tokens[at];
    if (!token) throw new UserInputError(`The expression ends too early. ${ADVICE}`);
    if (token.type === "number") { at += 1; return token.value; }
    if (token.type === "name") {
      at += 1;
      if (Object.hasOwn(CONSTANTS, token.value)) return CONSTANTS[token.value];
      if (!Object.hasOwn(FUNCTIONS, token.value)) throw new UserInputError(`"${token.value}" is not known here. ${ADVICE}`);
      if (!isOperator("(")) throw new UserInputError(`${token.value} needs brackets: ${token.value}(…).`);
      at += 1;
      deeper();
      const value = sum();
      depth -= 1;
      if (!isOperator(")")) throw new UserInputError("A bracket is not closed.");
      at += 1;
      return FUNCTIONS[token.value](value);
    }
    if (token.value === "(") {
      at += 1;
      deeper();
      const value = sum();
      depth -= 1;
      if (!isOperator(")")) throw new UserInputError("A bracket is not closed.");
      at += 1;
      return value;
    }
    throw new UserInputError(`"${token.value}" stands in the wrong place. ${ADVICE}`);
  }

  function percent() {
    let value = primary();
    while (isOperator("%")) { at += 1; value /= 100; }
    return value;
  }

  function power() {
    const base = percent();
    if (!isOperator("^")) return base;
    at += 1;
    deeper();
    const exponent = signed();
    depth -= 1;
    return base ** exponent;
  }

  function signed() {
    if (isOperator("-")) { at += 1; deeper(); const value = -signed(); depth -= 1; return value; }
    if (isOperator("+")) { at += 1; deeper(); const value = signed(); depth -= 1; return value; }
    return power();
  }

  function product() {
    let value = signed();
    while (isOperator("*") || isOperator("/")) {
      const operator = tokens[at].value;
      at += 1;
      const right = signed();
      if (operator === "/" && right === 0) throw new UserInputError("A division by zero.");
      value = operator === "*" ? value * right : value / right;
    }
    return value;
  }

  function sum() {
    let value = product();
    while (isOperator("+") || isOperator("-")) {
      const operator = tokens[at].value;
      at += 1;
      const right = product();
      value = operator === "+" ? value + right : value - right;
    }
    return value;
  }

  const value = sum();
  if (at < tokens.length) throw new UserInputError(`"${tokens[at].value}" stands in the wrong place. ${ADVICE}`);
  if (!Number.isFinite(value)) throw new UserInputError("The result is not a number (too large, or the root of a negative number).");
  return value;
}

/** A result as a person writes it: at most 12 significant digits, no trailing zeros, no "1e+21" for ordinary sizes. */
export function formatNumber(value) {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const rounded = Number(value.toPrecision(12));
  return Math.abs(rounded) >= 1e15 || (Math.abs(rounded) < 1e-6 && rounded !== 0) ? rounded.toExponential() : String(rounded);
}

/** Whether Node knows this time zone ("Europe/Amsterdam", "UTC"). */
export function knownTimeZone(zone) {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: String(zone) });
    return true;
  } catch {
    return false;
  }
}

/** "Saturday 19 December 2026, 14:05 (Europe/Amsterdam, UTC+1)": the date and time in a time zone. */
export function timeIn(zone, now = new Date()) {
  if (!knownTimeZone(zone)) throw new UserInputError(`"${zone}" is not a time zone. Give one such as Europe/Amsterdam, America/New_York or Asia/Tokyo.`);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  const offset = part("timeZoneName").replace("GMT", "UTC") || "UTC";
  // The name as it was asked for: Node gives some zones an older name back (Asia/Kolkata as Asia/Calcutta).
  const name = String(zone).trim();
  const utc = offset === "UTC" || offset === "UTC+0";
  return `${part("weekday")} ${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} (${name}${name === "UTC" && utc ? "" : `, ${utc ? "UTC" : offset}`})`;
}

/** The time zone of this computer. */
export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * The line the chat gives the model with every question: the date and time on this computer, and the owner's home
 * place unless the conversation searches the web (a place in a search would leave the computer).
 */
export function nowNote({ now = new Date(), timeZone = localTimeZone(), home = null, web = false } = {}) {
  const place = home && !web ? ` The user's home is ${home}, unless the user says where they are now.` : "";
  return `(Note from Arviro, not the user: it is now ${timeIn(timeZone, now)} on this computer.${place})`;
}
