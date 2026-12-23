// Remembered conversations (chat.remember): each turn of the chat is saved as a Markdown document in a source the
// owner appoints, and that source is indexed again, so that a later conversation can find what was said before.
// Whether others can find a conversation follows from the source it is saved in: a private source stays private.
//
// A chat app sends the whole conversation with every request and no name for it, so a conversation is recognised
// by its content: the answers the assistant gave are the anchor (the app sends them back as they were), the
// user's messages are compared by their end (an app may put material in front of a message, such as web results,
// in one request and leave it out in the next). The rules, for a saved conversation S and an incoming one T:
// - S is the beginning of T: the same conversation, a turn further. T replaces S.
// - S and T are equally long and differ in the last turn only: the last answer was asked again, or the last
//   question was edited. T replaces S. (For a conversation of one turn the question must be the same.)
// - anything else (an earlier turn was changed, or another conversation began with the same answer): T is saved
//   beside S.
// One case leaves two files: a first answer that is asked again differs from the first try in the only anchor there is.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createEmbedder } from "./embeddings.js";
import { withPhotoMark } from "./images.js";
import { buildIndex } from "./indexer.js";
import { normalizeComparable } from "./text.js";

/** The folder inside the source that holds what is needed to recognise a conversation; hidden, so never indexed or read. */
export const STATE_DIR = ".conversations";
const KEY_CHARS = 16;
// Conversations that begin with the same answer and go on differently are kept beside each other, up to this many.
const MAX_BRANCHES = 40;
// How much of the end of a user's message is compared.
const TAIL_CHARS = 2000;
// A longer message of the user (a pasted document, web results an app put in front) is saved as its start and its end.
const MAX_QUESTION_CHARS = 6000;
const QUESTION_HEAD_CHARS = 1500;
const QUESTION_TAIL_CHARS = 4000;
const MAX_ANSWER_CHARS = 200_000;
const TITLE_CHARS = 100;
const SLUG_CHARS = 48;
// A long first message has its question at the end.
const TITLE_FROM_END = 300;

/** Whitespace as one space; what is compared between requests. */
const squeeze = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const hashOf = (text) => crypto.createHash("sha256").update(squeeze(text)).digest("hex").slice(0, KEY_CHARS);
const tailOf = (text) => squeeze(text).slice(-TAIL_CHARS);
/** Two messages of the user are the same when one ends with the other. */
const sameQuestion = (left, right) => Boolean(left && right) && (left.endsWith(right) || right.endsWith(left));

const two = (number) => String(number).padStart(2, "0");
const dayOf = (date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const minuteOf = (date) => `${dayOf(date)} ${two(date.getHours())}:${two(date.getMinutes())}`;

/**
 * The turns of a conversation as a chat app or the Chat tab sends it: [{ user, answer }] for the turns that were
 * answered, and the user's last message, which is the question of this turn. Lookups and their results are left out.
 * Returns null when the conversation does not end with a message of the user.
 */
export function turnsOf(messages) {
  if (!Array.isArray(messages)) return null;
  const earlier = [];
  let asked = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const text = typeof message.content === "string" ? message.content : "";
    // A photo is not saved: the question says that one came with it (src/images.js).
    const content = message.role === "user" ? withPhotoMark(text, Array.isArray(message.images) ? message.images.length : 0) : text;
    if (!content.trim()) continue;
    if (message.role === "user") asked.push(content);
    else if (message.role === "assistant" && !message.tool_calls?.length && asked.length) {
      earlier.push({ user: asked.join("\n\n"), answer: content });
      asked = [];
    }
  }
  return asked.length ? { earlier, question: asked.join("\n\n") } : null;
}

/** A title for a conversation: the user's first message on one line; of a long message, its last line. */
export function titleOf(question) {
  let text = String(question ?? "").trim();
  if (text.length > TITLE_FROM_END) text = text.slice(text.lastIndexOf("\n") + 1);
  let start = 0;
  while (start < text.length && (text[start] === "#" || text[start] === " ")) start += 1;
  const title = squeeze(text.slice(start));
  return (title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title) || "Conversation";
}

function slugOf(title) {
  const words = [...normalizeComparable(title).replaceAll(" ", "-")].slice(0, SLUG_CHARS).join("");
  let end = words.length;
  while (end > 0 && words[end - 1] === "-") end -= 1;
  return words.slice(0, end) || "conversation";
}

function clipQuestion(text) {
  const trimmed = String(text).trim();
  if (trimmed.length <= MAX_QUESTION_CHARS) return trimmed;
  const left = trimmed.length - QUESTION_HEAD_CHARS - QUESTION_TAIL_CHARS;
  return `${trimmed.slice(0, QUESTION_HEAD_CHARS)}\n\n[… ${left} characters left out …]\n\n${trimmed.slice(-QUESTION_TAIL_CHARS)}`;
}

/** The document of a conversation. `turns` are { user, answer, at } with `at` a Date or null. */
export function renderConversation({ title, assistantName, created, turns }) {
  const lines = [
    `# ${title}`,
    "",
    `A conversation with ${assistantName}, saved by Arviro; started ${minuteOf(created)}. What the user said here is theirs. An earlier answer of the assistant is not proof: check a fact from it in the other sources.`,
  ];
  for (const turn of turns) {
    const time = turn.at ? ` (${minuteOf(turn.at)})` : "";
    lines.push("", `## Question${time}`, "", clipQuestion(turn.user), "", `## Answer${time}`, "", String(turn.answer).trim().slice(0, MAX_ANSWER_CHARS));
  }
  return `${lines.join("\n")}\n`;
}

function readRecord(file) {
  let record;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  if (!record || typeof record.file !== "string" || !Array.isArray(record.turns) || !record.turns.length) return null;
  if (!record.turns.every((turn) => turn && typeof turn.user === "string" && typeof turn.answer === "string")) return null;
  // The file name is Arviro's own; one that is not (the record was edited) is not followed.
  if (record.file.includes("/") || record.file.includes("\\") || record.file.startsWith(".") || !record.file.endsWith(".md")) return null;
  return record;
}

/** How a saved conversation relates to an incoming one: "continue", "redo" or null. `earlier` are { user, answer } as tails and hashes. */
function relation(record, earlier, question) {
  const saved = record.turns;
  const same = (index) => saved[index].answer === earlier[index].answer && sameQuestion(saved[index].user, earlier[index].user);
  if (saved.length <= earlier.length) {
    for (let index = 0; index < saved.length; index += 1) if (!same(index)) return null;
    return "continue";
  }
  if (saved.length !== earlier.length + 1) return null;
  for (let index = 0; index < earlier.length; index += 1) if (!same(index)) return null;
  return earlier.length || sameQuestion(saved[0].user, question) ? "redo" : null;
}

function writeAtomic(file, text) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * @param {object} options
 * @param {() => object} options.getArviro  the running application
 * @param {number} [options.indexDelayMs]   how long after a turn the source is indexed again; turns close together share one run
 */
export function createMemory({ getArviro, log = () => {}, fetchImpl = fetch, indexDelayMs = 2000 }) {
  const waiting = new Set();
  let timer = null;
  let running = null;

  async function indexNow() {
    const ids = [...waiting];
    waiting.clear();
    const { config } = getArviro();
    const only = ids.filter((id) => config.sources[id]?.type === "documents");
    if (!only.length) return;
    try {
      const summary = await buildIndex(config, createEmbedder(config.embedding, { fetchImpl }), { only, log: (line) => { if (!line.startsWith("documents stored:")) log(`chat.remember: ${line}`); } });
      if (summary.skipped) log(`chat.remember: the conversations are saved but not indexed: ${summary.skipped}`);
    } catch (error) {
      log(`chat.remember: indexing the conversations failed: ${error.message}`);
    }
  }

  function start() {
    timer = null;
    if (running) return;
    running = indexNow().finally(() => {
      running = null;
      if (waiting.size && !timer) start();
    });
  }

  function schedule(id) {
    waiting.add(id);
    if (timer || running) return;
    timer = setTimeout(start, indexDelayMs);
    timer.unref?.();
  }

  /** Resolves when every saved conversation is in the index (it does not wait for the delay). */
  async function settled() {
    if (timer) { clearTimeout(timer); start(); }
    while (running) await running;
  }

  /** The sources a conversation in this scope may live in, the one for new conversations last. */
  function storesFor(config, scope) {
    const id = config.chat.remember[scope];
    const target = id ? config.sources[id] : null;
    if (!target) return [];
    // A conversation that was saved through the scope of all sources stays where it is, whatever scope a later turn has.
    const first = scope === "public" && config.chat.remember.all && config.chat.remember.all !== id ? config.sources[config.chat.remember.all] : null;
    return first ? [first, target] : [target];
  }

  /**
   * The saved conversation an incoming one belongs to, in one source: { name, record } or null, and the first
   * free name for a conversation with this key.
   */
  function locate(source, key, earlier, question) {
    const folder = path.join(source.root, STATE_DIR);
    let best = null;
    let free = null;
    for (let branch = 1; branch <= MAX_BRANCHES; branch += 1) {
      const name = branch === 1 ? key : `${key}-${branch}`;
      const record = readRecord(path.join(folder, `${name}.json`));
      if (!record) {
        if (!free && !fs.existsSync(path.join(folder, `${name}.json`))) free = name;
        continue;
      }
      const how = relation(record, earlier, question);
      if (!how) continue;
      const rank = how === "continue" ? record.turns.length + 1 : 0;
      if (!best || rank > best.rank) best = { name, record, rank };
    }
    return { found: best, free };
  }

  /**
   * The conversation of a request, before its turn runs.
   * @returns {{ exclude: { source: string, path: string }[], save(answer: string): void } | null}
   *   null when this scope is not remembered. `exclude` names the documents of this same conversation, which a
   *   search in this turn leaves out: the model has the conversation already.
   */
  function open(messages, scope = "all") {
    let stores;
    let turns;
    try {
      stores = storesFor(getArviro().config, scope);
      turns = stores.length ? turnsOf(messages) : null;
    } catch (error) {
      log(`chat.remember: ${error.message}`);
      return null;
    }
    if (!turns) return null;
    const earlier = turns.earlier.map((turn) => ({ user: tailOf(turn.user), answer: hashOf(turn.answer) }));
    const question = tailOf(turns.question);
    const exclude = [];
    if (earlier.length) {
      try {
        const { config } = getArviro();
        // Every source that remembers is looked at: a conversation that began in the other scope has its document there.
        for (const id of new Set(Object.values(config.chat.remember))) {
          const found = config.sources[id] ? locate(config.sources[id], earlier[0].answer, earlier, question).found : null;
          if (found) exclude.push({ source: id, path: found.record.file });
        }
      } catch (error) {
        log(`chat.remember: ${error.message}`);
      }
    }

    function save(answer) {
      try {
        if (!String(answer ?? "").trim()) return;
        const now = new Date();
        const all = [...earlier, { user: question, answer: hashOf(answer) }];
        // The first answer names a conversation. A first turn is therefore found again only as the same question
        // with the very same answer.
        const key = all[0].answer;
        let place = null;
        for (const source of stores) {
          // The folder is the owner's to make: a disk that is not connected must not get a folder in its place.
          if (!fs.existsSync(source.root)) {
            if (source === stores.at(-1)) return log(`chat.remember: this conversation is not saved: the folder of the source "${source.id}" does not exist`);
            continue;
          }
          const { found, free } = locate(source, key, earlier, question);
          if (found) { place = { source, name: found.name, record: found.record }; break; }
          // A new conversation goes to the source of its own scope, the last one.
          if (source === stores.at(-1) && free) place = { source, name: free, record: null };
        }
        if (!place) return log("chat.remember: this conversation is not saved: too many conversations begin with the same answer");
        const { source, name, record } = place;
        const created = record?.created && !Number.isNaN(Date.parse(record.created)) ? new Date(record.created) : now;
        const texts = [...turns.earlier, { user: turns.question, answer }];
        const title = titleOf(texts[0].user);
        // The time of a turn that was saved before is kept; a turn Arviro did not see has none.
        const times = all.map((turn, index) => {
          if (index === all.length - 1) return now.toISOString();
          const before = record?.turns[index];
          return before && before.answer === turn.answer && typeof before.at === "string" && !Number.isNaN(Date.parse(before.at)) ? before.at : null;
        });
        const file = record?.file || `${dayOf(created)}-${slugOf(title)}-${name}.md`;
        fs.mkdirSync(path.join(source.root, STATE_DIR), { recursive: true, mode: 0o700 });
        writeAtomic(path.join(source.root, file), renderConversation({
          title,
          assistantName: getArviro().config.chat.assistantName,
          created,
          turns: texts.map((turn, index) => ({ ...turn, at: times[index] ? new Date(times[index]) : null })),
        }));
        writeAtomic(path.join(source.root, STATE_DIR, `${name}.json`), `${JSON.stringify({ file, created: created.toISOString(), turns: all.map((turn, index) => ({ ...turn, at: times[index] })) })}\n`);
        schedule(source.id);
      } catch (error) {
        log(`chat.remember: the conversation could not be saved: ${error.message}`);
      }
    }

    return { exclude, save };
  }

  return { open, settled };
}
