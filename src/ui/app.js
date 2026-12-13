// The admin page. Talks to /admin/api/ (see src/admin.js); no framework, no external files.
import { parseMarkdown } from "./markdown.js";

const $ = (selector) => document.querySelector(selector);
const state = { overview: null, token: sessionStorage.getItem("arviro-token") || "", polling: null, folder: null, lastCheck: null };

function el(tag, attributes = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) node.append(child);
  return node;
}

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast${isError ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), isError ? 8000 : 3500);
}

async function api(route, { method = "GET", body = null, query = {} } = {}) {
  const url = new URL(`/admin/api/${route}`, location.href);
  for (const [key, value] of Object.entries(query)) if (value !== "" && value != null) url.searchParams.set(key, value);
  const headers = {};
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (response.status === 401) {
    $("#token-panel").classList.remove("hidden");
    throw new Error("Enter the server token first.");
  }
  const data = await response.json().catch(() => ({ error: `The server answered ${response.status}.` }));
  if (!response.ok) throw new Error(data.error || `The server answered ${response.status}.`);
  $("#token-panel").classList.add("hidden");
  return data;
}

const bytes = (value) => {
  if (value == null) return "?";
  if (value < 1024) return `${value} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let number = value / 1024;
  let unit = 0;
  while (number >= 1000 && unit < units.length - 1) { number /= 1024; unit += 1; }
  return `${number < 10 ? number.toFixed(1) : Math.round(number)} ${units[unit]}`;
};
const age = (days) => (days == null ? "" : days < 1 ? "today" : days < 60 ? `${Math.floor(days)} days old` : days < 730 ? `${Math.floor(days / 30)} months old` : `${Math.floor(days / 365)} years old`);
const day = (iso) => (iso ? String(iso).slice(0, 10) : "");

/** The first column of a table: a name that stays on one line unless it is long, as the path of a downloaded file can be. */
const labelCell = (children) => el("td", { class: "label" }, el("div", {}, children));

function copyButton(text) {
  return el("button", { class: "secondary small", type: "button", onclick: () => navigator.clipboard?.writeText(text).then(() => toast("Copied.")) }, "Copy");
}

function renderChecks(checks) {
  const body = $("#checks tbody");
  body.replaceChildren(...checks.map((check) => {
    const cells = [
      el("td", { class: `state ${check.ok ? "ok" : "bad"}`, text: check.ok ? "✓" : "✗" }),
      labelCell(check.label),
    ];
    const detail = el("td", { class: "detail" }, [el("div", { text: check.detail })]);
    if (!check.ok && check.advice) {
      const advice = el("div", { class: "advice muted" }, [check.advice.text, " "]);
      if (check.advice.command) advice.append(el("code", { text: check.advice.command }), copyButton(check.advice.command));
      if (check.advice.url) advice.append(" ", el("a", { href: check.advice.url, target: "_blank", rel: "noreferrer", text: check.advice.url }));
      detail.append(advice);
    }
    if (!check.ok && check.fix) {
      const labels = { "ollama-pull": "Pull the model", "ollama-pull-chat": "Pull the chat model", index: "Build the index", "library-update": "Run the library update", "kiwix-tools": "Install kiwix-tools" };
      detail.append(el("div", { class: "advice" }, el("button", { class: "small", type: "button", onclick: () => startJob({ job: check.fix }) }, labels[check.fix] || "Fix")));
    }
    cells.push(detail);
    return el("tr", {}, cells);
  }));
}

function renderSources(sources) {
  const rows = sources.filter((source) => source.type === "documents").map((source) => el("tr", {}, [
    el("td", { class: `state ${source.exists ? "ok" : "bad"}`, text: source.exists ? "✓" : "✗" }),
    labelCell([el("b", { text: source.id }), source.private ? el("span", { class: "muted", text: " private" }) : ""]),
    el("td", { class: "detail" }, [el("div", { text: source.path }), el("div", { class: "muted", text: source.description })]),
    el("td", {}, el("button", { class: "secondary small", type: "button", onclick: () => removeSource(source.id) }, "Remove")),
  ]));
  $("#sources tbody").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { class: "muted", text: "No document folders yet." }))]));
}

/** What the last "Check for updates" said about one item, as a short line. */
function verdictOf(check) {
  if (!check) return null;
  const remote = check.remote ? `${check.remote.file}${check.remote.bytes ? ` (${bytes(check.remote.bytes)})` : ""}${check.kind === "map" && check.remote.modifiedAt ? ` dated ${day(check.remote.modifiedAt)}` : ""}` : "";
  if (check.verdict === "newer") return { text: `NEWER: ${remote}`, bad: true };
  if (check.verdict === "missing") return { text: `AVAILABLE: ${remote}`, bad: true };
  if (check.verdict === "damaged") return { text: "DAMAGED: differs from what was downloaded; Update now downloads it again", bad: true };
  if (check.verdict === "current") return { text: "up to date", bad: false };
  if (check.verdict === "due") return { text: "DUE: older than its refreshDays; Update now fetches it again", bad: true };
  if (check.verdict === "unknown") return { text: "cannot tell whether a newer version exists", bad: false };
  if (check.verdict === "error") return { text: `ERROR: ${check.error}`, bad: true };
  return null;
}

function renderDownloads(overview) {
  const managed = new Set(overview.downloads.map((item) => `${item.kind}:${item.id}`));
  const rows = overview.library.map((row) => {
    const facts = row.exists
      ? [row.file, bytes(row.bytes), `${row.kind === "zim" ? "edition" : "dated"} ${row.edition || "?"}`, age(row.ageDays), row.verifiedAt ? `checksum verified ${day(row.verifiedAt)}` : row.pinned ? "checksum pinned, not yet verified" : "checksum unknown"]
      : ["not downloaded yet"];
    const verdict = verdictOf(state.lastCheck?.[`${row.kind}:${row.id}`]);
    return el("tr", {}, [
      el("td", { class: `state ${row.exists ? "ok" : "bad"}`, text: row.exists ? "✓" : "–" }),
      labelCell([el("b", { text: row.id }), el("span", { class: "muted", text: ` ${row.kind}` })]),
      el("td", { class: "detail" }, [
        el("div", { text: facts.join("  ·  ") }),
        row.note ? el("div", { class: "muted", text: row.note }) : "",
        row.managed ? "" : el("div", { class: "muted", text: "not in the download list; it stays as it is" }),
        verdict ? el("div", { class: verdict.bad ? "bad" : "ok", text: verdict.text }) : "",
      ]),
      el("td", {}, managed.has(`${row.kind}:${row.id}`) ? el("button", { class: "secondary small", type: "button", onclick: () => removeDownload(row.id) }, "Remove") : ""),
    ]);
  });
  $("#downloads tbody").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { class: "muted", text: "Nothing yet. Add an encyclopedia, a map or a file below." }))]));
  $("#download-dirs").textContent = `ZIM files go to ${overview.defaults.zimDir}; map extracts to ${overview.defaults.mapsDir} unless maps.regions says otherwise; files go into the document folder you choose. After an update the index runs by itself; restart the server after a new ZIM edition.`;
  // The file form needs a document folder to put the file in.
  const folders = overview.sources.filter((source) => source.type === "documents");
  const select = $("#file-source");
  const chosen = select.value;
  select.replaceChildren(...folders.map((source) => el("option", { value: source.id, text: source.id })));
  if (folders.some((source) => source.id === chosen)) select.value = chosen;
  $("#file-form").classList.toggle("hidden", !folders.length);
  $("#file-note").classList.toggle("hidden", folders.length > 0);
  const hasDownloads = overview.downloads.length > 0;
  $("#library-check").disabled = !hasDownloads;
  $("#library-update").disabled = !hasDownloads;
}

function renderConnect(overview) {
  const { server } = overview.config;
  const host = server.host === "0.0.0.0" || server.host === "::" ? location.hostname : server.host;
  const base = `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`;
  // Tokens are an option. Without one, the page says nothing about them.
  const tokens = server.hasToken || server.hasPublicToken;
  const rows = [
    ["All sources", `${base}/mcp`, server.hasToken ? "Bearer token: server.authToken" : tokens ? "no token" : ""],
    ["Public sources only", `${base}/public/mcp`, server.hasPublicToken ? "Bearer token: server.publicToken" : tokens ? "no token" : ""],
    ["The assistant as a model, all sources", `${base}/v1`, server.hasToken ? "API key: server.authToken" : tokens ? "no key" : ""],
    ["The assistant as a model, public sources only", `${base}/public/v1`, server.hasPublicToken ? "API key: server.publicToken" : tokens ? "no key" : ""],
    ["This page", `${base}/admin/`, "from this computer"],
  ];
  for (const node of document.querySelectorAll(".with-token")) node.classList.toggle("hidden", !tokens);
  $("#connect tbody").replaceChildren(...rows.map(([label, url, note]) => el("tr", {}, [
    labelCell(label),
    el("td", { class: "detail" }, [el("code", { text: url }), " ", copyButton(url)]),
    el("td", { class: "muted detail", text: note }),
  ])));
  $("#stdio-snippet").textContent = JSON.stringify({ mcpServers: { arviro: { command: "node", args: ["/path/to/arviro/bin/arviro.js", "stdio"] } } }, null, 2);
}

function renderJob(job) {
  const panel = $("#job-panel");
  if (!job) return panel.classList.add("hidden");
  panel.classList.remove("hidden");
  $("#job-title").textContent = job.name;
  const status = $("#job-status");
  status.textContent = job.status === "running" ? "running…" : job.status === "done" ? "done" : `failed: ${job.error}`;
  status.className = `pill ${job.status}`;
  const log = $("#job-log");
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.textContent = job.lines.join("\n") || "…";
  if (atBottom) log.scrollTop = log.scrollHeight;
  if (job.status === "running" && !state.polling) state.polling = setTimeout(pollJob, 1000);
}

async function pollJob() {
  state.polling = null;
  try {
    const { job } = await api("jobs");
    renderJob(job);
    if (job && job.status !== "running") {
      // The outcome of a check is shown in the download table; an update makes an earlier check stale.
      if (job.name === "library check" && Array.isArray(job.result)) state.lastCheck = Object.fromEntries(job.result.map((row) => [`${row.kind}:${row.id}`, row]));
      else if (job.name === "library update") state.lastCheck = null;
      toast(job.status === "done" ? `${job.name}: done.` : `${job.name} failed.`, job.status !== "done");
      await refresh();
    }
  } catch (error) {
    toast(error.message, true);
  }
}

async function startJob(body) {
  try {
    const { job } = await api("jobs", { method: "POST", body });
    renderJob(job);
    $("#job-panel").scrollIntoView({ block: "nearest" });
  } catch (error) {
    toast(error.message, true);
  }
}

function render(overview) {
  state.overview = overview;
  $("#version").textContent = overview.version;
  $("#config-line").textContent = `${overview.config.missing ? "No configuration file yet; it will be written to" : "Configuration:"} ${overview.config.path}`;
  renderChecks(overview.checks);
  renderSources(overview.sources);
  renderDownloads(overview);
  renderConnect(overview);
  renderJob(overview.job);
}

/** Loads the overview again; false when that failed. */
async function refresh() {
  try {
    render(await api("overview"));
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

async function change(route, body) {
  try {
    render(await api(route, { method: "POST", body }));
    toast("Saved.");
  } catch (error) {
    toast(error.message, true);
  }
}

const removeSource = (id) => { if (confirm(`Remove the source "${id}" from the configuration? The files stay where they are.`)) change("sources/remove", { id }); };
const removeDownload = (id) => { if (confirm(`Stop updating "${id}"? The files already downloaded stay where they are.`)) change("downloads/remove", { id }); };

// Catalogue
/**
 * A book of more than a megabyte per page is mostly files (PDF, video, e-books), and the assistant can use its
 * pages only. That is a list of titles in a collection of PDF files, a description per talk in a collection of
 * videos, and a summary per book in Project Gutenberg. The line says how many pages there are.
 */
const filesNote = (book) => (book.articles != null && book.bytes > 0 && book.bytes / Math.max(book.articles, 1) > 1_000_000
  ? `${book.articles} ${book.articles === 1 ? "page" : "pages"} in ${bytes(book.bytes)}: most of this book is files such as PDF, video or e-books. The assistant can search and read the pages only.`
  : "");

async function searchCatalogue() {
  const kind = $("#catalogue-kind").value;
  const query = $("#catalogue-query").value;
  const lang = $("#catalogue-lang").value;
  $("#catalogue-lang").disabled = false;
  $("#catalogue-note").textContent = "Searching…";
  let data;
  try {
    data = await api("catalogue", { query: { kind, query, lang } });
  } catch (error) {
    $("#catalogue-note").textContent = error.message;
    return;
  }
  const present = new Set(state.overview.downloads.map((item) => item.id));
  const rows = [];
  const addRow = (title, note, id, body, warning = "") => rows.push(el("tr", {}, [
    labelCell(el("b", { text: title })),
    el("td", { class: "detail" }, [el("div", { text: note }), warning ? el("div", { class: "bad", text: warning }) : ""]),
    el("td", {}, present.has(id) ? el("span", { class: "muted", text: "in the list" }) : el("button", { class: "small", type: "button", onclick: () => change("downloads", body) }, "Add")),
  ]));
  const searched = Boolean(query.trim());
  if (!searched) {
    let practical = false;
    for (const item of data.curated) {
      // The practical books come last, under a line of their own that says what they are and in which language.
      if (item.practical && !practical) {
        practical = true;
        const english = lang !== "eng" && data.curated.some((other) => other.practical && other.language === "eng");
        rows.push(el("tr", {}, el("td", { class: "subhead muted", colspan: "3", text: `Practical know-how for when there is no internet.${english ? " Where a book has no edition in your language, the English one is listed." : ""}` })));
      }
      addRow(item.title, item.kind === "zim" ? [item.name, item.size ? `about ${item.size}` : null, item.note].filter(Boolean).join(" · ") : item.url, item.kind === "zim" ? item.name : item.id, item.kind === "zim" ? { zim: item.name } : { map: item.id, url: item.url });
    }
  }
  if (kind === "zim") for (const book of data.results) addRow(book.title || book.name, [book.name, book.language, book.flavour, book.edition, bytes(book.bytes), book.summary].filter(Boolean).join(" · "), book.name, { zim: book.name }, filesNote(book));
  else for (const region of data.results) addRow(region.name, `${region.id} · ${region.url}`, region.suggestedId, { map: region.suggestedId, url: region.url });
  $("#catalogue tbody").replaceChildren(...rows);
  const languageName = $("#catalogue-lang").selectedOptions[0]?.textContent || "your language";
  $("#catalogue-note").textContent = data.error ? data.error : !searched ? `A few common choices for ${languageName}; choose another language, or search the catalogue for more.` : rows.length ? `${data.results.length} found.` : "Nothing found.";
}

// Folder browser
async function showFolder(target) {
  try {
    state.folder = await api("folders", { query: { path: target || "" } });
  } catch (error) {
    return toast(error.message, true);
  }
  $("#folder-current").textContent = state.folder.path;
  $("#folder-up").disabled = !state.folder.parent;
  $("#folder-list").replaceChildren(...state.folder.folders.map((folder) => el("li", { text: folder.name, onclick: () => showFolder(folder.path) })));
  const dialog = $("#folder-dialog");
  if (!dialog.open) dialog.showModal();
}

// Chat
const chat = { history: [], busy: false, controller: null, modelsLoaded: false };

function addBubble(role, text = "") {
  const node = el("div", { class: `msg ${role}`, text });
  $("#chat-messages").append(node);
  node.scrollIntoView({ block: "end" });
  return node;
}

/** DOM nodes for the tree of parseMarkdown; the model's text only ever becomes text nodes. */
function renderInline(parts) {
  return parts.map((part) => {
    if (typeof part === "string") return document.createTextNode(part);
    if (part.type === "br") return el("br");
    return el(part.type, {}, renderInline(part.children));
  });
}

function renderMarkdown(text) {
  return parseMarkdown(text).map((block) => {
    if (block.type === "pre") return el("pre", { text: block.children[0] });
    if (block.type === "h") return el(`h${Math.min(block.level + 2, 6)}`, {}, renderInline(block.children));
    if (block.type === "ul" || block.type === "ol") return el(block.type, {}, block.items.map((item) => el("li", {}, renderInline(item))));
    return el("p", {}, renderInline(block.children));
  });
}

/** An assistant bubble shows its text as Markdown; the raw text is kept on the node. */
function setAnswer(bubble, text) {
  bubble.dataset.raw = text;
  bubble.replaceChildren(...renderMarkdown(text));
}

function addCall(name, args) {
  const label = name === "search_library" ? `Searched ${args.source || "the library"}: "${args.query || ""}"${args.pathPrefix ? ` in ${args.pathPrefix}` : ""}`
    : name === "read_document" ? `Read ${args.source || ""}: ${args.path || ""}${args.offset ? ` from ${args.offset}` : ""}` : `${name} ${JSON.stringify(args)}`;
  const details = el("details", { class: "call" }, [el("summary", { text: label }), el("pre", { text: "…" })]);
  $("#chat-messages").append(details);
  details.scrollIntoView({ block: "end" });
  return details;
}

/** Under an answer: the documents the model actually opened, and those it only saw in search results. */
function showSources(bubble, turn) {
  const name = (item) => `${item.title || item.path}${item.path && item.title ? ` (${item.source}: ${item.path})` : ` (${item.source})`}`;
  const lines = [];
  if (turn.read?.length) lines.push(`Read: ${turn.read.map(name).join("; ")}`);
  if (turn.seen?.length) lines.push(`Seen in search results: ${turn.seen.slice(0, 6).map(name).join("; ")}${turn.seen.length > 6 ? "; …" : ""}`);
  if (!turn.looked && !turn.read?.length) lines.push("No library lookup in this answer.");
  if (!lines.length) return;
  const node = el("div", { class: "msg sources muted" }, lines.map((line) => el("div", { text: line })));
  if (bubble.isConnected) bubble.after(node);
  else $("#chat-messages").append(node);
}

async function loadModels() {
  const select = $("#chat-model");
  try {
    const data = await api("chat/models");
    const remembered = localStorage.getItem("arviro-chat-model");
    select.replaceChildren(...(data.models.length ? data.models.map((name) => el("option", { value: name, text: name })) : [el("option", { value: "", text: "no chat model in Ollama" })]));
    select.value = data.models.includes(remembered) ? remembered : data.default || data.models[0] || "";
    $("#chat-note").textContent = data.error ? `${data.error} The chat needs Ollama at ${data.url}.`
      : data.models.length ? "The model runs in Ollama on this computer and uses the same two tools a chat app gets. Nothing leaves this computer."
        : `Ollama at ${data.url} has no chat model yet. Pull one that can call tools; for this computer: ollama pull ${data.suggested || "qwen3.6"} (or use the button under Environment).`;
    chat.modelsLoaded = true;
  } catch (error) {
    $("#chat-note").textContent = error.message;
  }
}

async function sendChat() {
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text || chat.busy) return;
  const model = $("#chat-model").value;
  if (!model) return toast("Choose a model first.", true);
  localStorage.setItem("arviro-chat-model", model);
  input.value = "";
  chat.history.push({ role: "user", content: text });
  addBubble("user", text);
  chat.busy = true;
  chat.controller = new AbortController();
  $("#chat-send").classList.add("hidden");
  $("#chat-stop").classList.remove("hidden");
  let bubble = addBubble("assistant");
  let call = null;
  let thinking = null;
  // An answer that goes through the check round: shown dimmed until the final answer replaces it.
  let draft = null;
  // A thinking model's reasoning is shown dimmed while it streams, and folded away once the answer starts.
  const think = (text) => {
    if (!thinking) {
      thinking = el("details", { class: "call thinking", open: "" }, [el("summary", { text: "Thinking…" }), el("pre", { text: "" })]);
      bubble.before(thinking);
    }
    thinking.querySelector("pre").textContent += text;
    thinking.scrollIntoView({ block: "end" });
  };
  const doneThinking = () => {
    if (!thinking) return;
    thinking.removeAttribute("open");
    thinking.querySelector("summary").textContent = "Thought";
    thinking = null;
  };
  try {
    const headers = { "content-type": "application/json" };
    if (state.token) headers.authorization = `Bearer ${state.token}`;
    const response = await fetch("/admin/api/chat", { method: "POST", headers, body: JSON.stringify({ messages: chat.history, model }), signal: chat.controller.signal });
    if (response.status === 401) { $("#token-panel").classList.remove("hidden"); throw new Error("Enter the server token first."); }
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `The server answered ${response.status}.`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    const handle = (event) => {
      if (event.type === "thinking") { think(event.text); }
      else if (event.type === "token") { doneThinking(); setAnswer(bubble, (bubble.dataset.raw || "") + event.text); bubble.scrollIntoView({ block: "end" }); }
      else if (event.type === "tool") { doneThinking(); call = addCall(event.name, event.args); }
      else if (event.type === "toolResult") { if (call) call.querySelector("pre").textContent = event.text; call = null; }
      else if (event.type === "draft") {
        doneThinking();
        draft = { bubble, message: event.message };
        bubble.classList.add("draft");
        bubble = addBubble("assistant");
      }
      else if (event.type === "message") {
        chat.history.push(event.message);
        // The final answer takes the place of the one that was checked.
        if (draft && event.message.role === "assistant" && !event.message.tool_calls) { draft.bubble.remove(); draft = null; }
        // A turn that only calls tools has no text; its bubble goes, and a new one follows the tool result.
        if (event.message.role === "assistant" && !bubble.textContent) bubble.remove();
        if (event.message.role === "tool") bubble = addBubble("assistant");
      }
      else if (event.type === "retry") { setAnswer(bubble, ""); }
      else if (event.type === "note") { doneThinking(); bubble.before(el("div", { class: "msg note muted", text: event.text })); }
      else if (event.type === "turn") { showSources(bubble, event); }
      else if (event.type === "error") { addBubble("error", event.message); }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) handle(JSON.parse(line));
      }
    }
    doneThinking();
    if (!bubble.textContent) bubble.remove();
  } catch (error) {
    doneThinking();
    if (chat.controller.signal.aborted) { if (!bubble.textContent) bubble.textContent = "[stopped]"; }
    else addBubble("error", error.message);
  } finally {
    // Stopped or failed during the check: the answer that was being checked is the answer.
    if (draft) { draft.bubble.classList.remove("draft"); chat.history.push(draft.message); if (!bubble.textContent || bubble.textContent === "[stopped]") bubble.remove(); }
    chat.busy = false;
    chat.controller = null;
    $("#chat-send").classList.remove("hidden");
    $("#chat-stop").classList.add("hidden");
    input.focus();
  }
}

function newChat() {
  if (chat.busy) chat.controller?.abort();
  chat.history = [];
  $("#chat-messages").replaceChildren();
}

/** What a tab asks the server for by itself, when it does not have it yet. */
function loadTab(name) {
  if (name === "library" && !$("#catalogue tbody").children.length) searchCatalogue();
  if (name === "chat" && !chat.modelsLoaded) loadModels();
}

function init() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => {
      for (const other of document.querySelectorAll(".tab")) other.classList.toggle("active", other === tab);
      for (const pane of document.querySelectorAll(".tabpane")) pane.classList.toggle("active", pane.id === `tab-${tab.dataset.tab}`);
      loadTab(tab.dataset.tab);
    });
  }
  $("#chat-form").addEventListener("submit", (event) => { event.preventDefault(); sendChat(); });
  $("#chat-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendChat(); }
  });
  $("#chat-stop").addEventListener("click", () => chat.controller?.abort());
  $("#chat-new").addEventListener("click", newChat);
  $("#chat-model").addEventListener("change", () => localStorage.setItem("arviro-chat-model", $("#chat-model").value));
  $("#token-form").addEventListener("submit", (event) => {
    event.preventDefault();
    state.token = $("#token-input").value.trim();
    sessionStorage.setItem("arviro-token", state.token);
    $("#toast").classList.add("hidden");
    // The open tab asked without the token and was refused; with the token it asks again.
    refresh().then((ok) => { if (ok) loadTab($(".tab.active")?.dataset.tab); });
  });
  $("#recheck").addEventListener("click", refresh);
  $("#library-check").addEventListener("click", () => startJob({ job: "library-check" }));
  $("#library-update").addEventListener("click", () => startJob({ job: "library-update" }));
  $("#source-form").addEventListener("submit", (event) => {
    event.preventDefault();
    change("sources", { path: $("#source-path").value.trim(), id: $("#source-id").value.trim(), description: $("#source-description").value.trim(), private: $("#source-private").checked });
  });
  $("#source-path").addEventListener("change", () => {
    if ($("#source-id").value) return;
    const name = $("#source-path").value.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
    $("#source-id").value = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 31);
  });
  $("#browse").addEventListener("click", () => showFolder($("#source-path").value.trim() || state.overview?.defaults.home));
  $("#folder-up").addEventListener("click", () => showFolder(state.folder.parent));
  $("#folder-home").addEventListener("click", () => showFolder(state.folder.home));
  $("#folder-close").addEventListener("click", () => $("#folder-dialog").close());
  $("#folder-use").addEventListener("click", () => {
    $("#source-path").value = state.folder.path;
    $("#source-path").dispatchEvent(new Event("change"));
    $("#folder-dialog").close();
  });
  $("#file-form").addEventListener("submit", (event) => {
    event.preventDefault();
    change("downloads", { file: $("#file-path").value.trim(), source: $("#file-source").value, url: $("#file-url").value.trim(), checksum: $("#file-checksum").value.trim(), note: $("#file-note-text").value.trim() });
  });
  $("#file-url").addEventListener("change", () => {
    // The file name of the URL is a fair default for the path.
    if ($("#file-path").value) return;
    try { $("#file-path").value = decodeURIComponent(new URL($("#file-url").value.trim()).pathname.split("/").pop() || ""); } catch {}
  });
  $("#catalogue-form").addEventListener("submit", (event) => { event.preventDefault(); searchCatalogue(); });
  $("#catalogue-kind").addEventListener("change", searchCatalogue);
  $("#catalogue-lang").addEventListener("change", searchCatalogue);
  // The browser's language picks the curated choices to start with.
  const browserLanguage = { nl: "nld", de: "deu", fr: "fra" }[String(navigator.language || "").slice(0, 2).toLowerCase()] || "eng";
  if ([...$("#catalogue-lang").options].some((option) => option.value === browserLanguage)) $("#catalogue-lang").value = browserLanguage;
  refresh();
}

init();
