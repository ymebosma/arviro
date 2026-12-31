// The chat page (src/ui/chat.html): the chat alone, for the people who use the library, on any device that can
// reach the server. It is served on /chat/ for all sources and on /public/chat/ for the public ones, and follows
// the rules of /mcp and /public/mcp: the same tokens, the same Host and Origin checks. It has no call that changes
// anything on the server; the configuration, the downloads and the jobs are on the admin page, which stays with
// the computer itself. The conversation is run by chat.js with the MCP tools of the scope, as for a chat app.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UI_DIR = fileURLToPath(new URL("./ui/", import.meta.url));
const STATIC = { "": "chat.html", "chat.js": "chat.js", "chatview.js": "chatview.js", "markdown.js": "markdown.js", "speech.js": "speech.js", "languages.js": "languages.js", "style.css": "style.css" };
const CONTENT_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

/** A static file of the chat page, or null. */
export function chatPageFile(name) {
  const file = Object.hasOwn(STATIC, name) ? STATIC[name] : null;
  if (!file) return null;
  return { body: fs.readFileSync(path.join(UI_DIR, file)), type: CONTENT_TYPES[path.extname(file)] };
}

/**
 * What the page needs before the first question: the assistant's name, whether the chat can answer, and the
 * sources of the scope with their descriptions.
 * `problem` is for the reader of the page, in safe words.
 * @param {object} arviro
 * @param {"all"|"public"} scope
 * @param {() => Promise<string[]>} models  the chat models Ollama has
 * @param {string|null} [unlisted]  the address the page was opened at, when the server does not accept questions from it
 */
export async function chatPageInfo(arviro, scope, models, unlisted = null) {
  const { config } = arviro;
  // `web`: the owner has switched the web on (web.search), so the page offers its switch.
  const info = { name: config.chat.assistantName, ready: false, problem: null, web: arviro.web.enabled };
  if (unlisted != null) {
    // The address is the caller's own text; only a plain host name with a port is shown back.
    const address = /^[a-z0-9.\-[\]:]{1,80}$/.test(unlisted) ? unlisted : null;
    info.problem = `Questions cannot be asked from this address yet. The owner adds ${address ? `"${address}"` : "it"} to server.allowedHosts in the configuration of Arviro.`;
    // For the page, which says the same in the reader's language.
    info.unlisted = address || "";
  } else if (config.embedding.provider !== "ollama" && !config.chat.url) info.problem = "The chat is not set up on this server yet: it needs Ollama (chat.url).";
  else if (!arviro.sources(scope).length) info.problem = "This library has no sources yet.";
  else if (!config.chat.model) {
    // Without chat.model the chat uses the first chat model Ollama has.
    const found = await models().catch(() => null);
    if (!found) info.problem = "Ollama is not reachable on the server.";
    else if (!found.length) info.problem = "Ollama on the server has no chat model yet.";
  }
  info.ready = !info.problem;
  // The sources of this scope, for the reader to choose from: what the tools tell any chat app of the scope.
  // Not at an address the server takes no questions from.
  info.sources = unlisted != null ? [] : arviro.sources(scope).map((source) => ({
    id: source.id,
    // The owner's name and line for readers (chat.sourceNames); without them the page makes do with the description.
    ...config.chat.sourceNames[source.id],
    description: String(source.description || ""),
    kind: source.type === "kiwix" ? "book" : source.type === "maps" ? "map" : "documents",
    ...(source.type === "kiwix" && source.language ? { language: source.language } : {}),
  }));
  // The order of the owner's entries is the order on the page: of the groups, and of the sources inside a group.
  const entered = new Map(Object.keys(config.chat.sourceNames).map((id, index) => [id, index]));
  const place = (source) => entered.get(source.id) ?? entered.size;
  info.sources = info.sources.map((source, index) => [source, index]).sort(([a, at], [b, bt]) => place(a) - place(b) || at - bt).map(([source]) => source);
  // The owner's groups, in the order of the configuration, as far as a source of this scope is in them.
  const inScope = new Set(info.sources.map((source) => source.id));
  info.groups = [...new Set(Object.entries(config.chat.sourceNames).filter(([id, entry]) => entry.group && inScope.has(id)).map(([, entry]) => entry.group))];
  return info;
}
