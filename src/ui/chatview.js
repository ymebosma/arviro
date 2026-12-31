// A conversation on a page: the bubbles, the model's work (thinking, lookups, notes) and one turn sent to the
// server. Used by the Chat tab of the admin page and by the chat page (chat.html).
import { parseMarkdown } from "./markdown.js";
import { languageByCode, textToTranslate, translateRequest } from "./languages.js";
import { createReader } from "./speech.js";

export function el(tag, attributes = {}, children = []) {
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

/** The words the view shows itself. A page may give its own, in the reader's language. */
export const LABELS = Object.freeze({
  thinking: "Thinking…",
  thought: "Thought",
  working: "Working…",
  stopped: "[stopped]",
  searched: (source, query, prefix) => (source === "web" ? `Searched the web: "${query}"` : `Searched ${source || "the library"}: "${query}"${prefix ? ` in ${prefix}` : ""}`),
  read: (source, path, offset) => (source === "web" ? `Read on the web: ${path}` : `Read ${source}: ${path}${offset ? ` from ${offset}` : ""}`),
  calculated: (expression, zone) => [expression ? `Calculated ${expression}` : "", zone ? `Looked up the time in ${zone}` : ""].filter(Boolean).join("; "),
  readList: "Read",
  seenList: "Seen in search results",
  noLookup: "No library lookup in this answer.",
  lookups: (count) => (count === 1 ? "1 lookup" : `${count} lookups`),
  token: "Enter the server token first.",
  failed: (status) => `The server answered ${status}.`,
  photo: "Photo",
  removePhoto: "Remove photo",
  photos: (count) => (count === 1 ? "[photo]" : `[${count} photos]`),
  photoFailed: "This photo could not be opened.",
  readAloud: "Read aloud",
  stopReading: "Stop",
  noVoice: "This device has no voice for this language.",
  missingVoice: (names) => `No voice on this device for: ${names}.`,
});

// A photo for a question: drawn again in the browser at most this many pixels on its long side, as JPEG. Drawing it
// again also leaves out what the camera wrote into the file besides the picture, such as the place it was taken.
export const PHOTO_PIXELS = 1600;
// Photos with one question, and photos of a conversation sent with a turn: those of the newest questions.
export const MAX_PHOTOS = 3;

/** A picture file as a JPEG data: URL of at most PHOTO_PIXELS on its long side. */
export async function photoFromFile(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, PHOTO_PIXELS / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  // A transparent picture gets a white ground: JPEG has no transparency.
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return canvas.toDataURL("image/jpeg", 0.85);
}

/**
 * The photos chosen for the next question: `button` opens the file picker of `input` (on a phone also the camera),
 * `strip` shows them, each with a button that removes it.
 */
export function createPhotoPicker({ button, input, strip, labels = {}, onError = () => {} }) {
  const words = { ...LABELS, ...labels };
  let photos = [];
  const render = () => {
    strip.replaceChildren(...photos.map((photo, index) => el("span", { class: "photochip" }, [
      el("img", { src: photo, alt: words.photo }),
      el("button", { type: "button", class: "secondary small", title: words.removePhoto, "aria-label": words.removePhoto, text: "×", onclick: () => { photos.splice(index, 1); render(); } }),
    ])));
    strip.classList.toggle("hidden", !photos.length);
    button.disabled = photos.length >= MAX_PHOTOS;
  };
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const files = [...input.files].slice(0, MAX_PHOTOS - photos.length);
    input.value = "";
    for (const file of files) {
      try { photos.push(await photoFromFile(file)); } catch { onError(words.photoFailed); }
    }
    render();
  });
  return {
    get count() { return photos.length; },
    /** The chosen photos, as data: URLs; the strip is emptied. */
    take() { const taken = photos; photos = []; render(); return taken; },
  };
}

/** The conversation as it is sent: the photos of the newest questions only, MAX_PHOTOS in all. */
function withNewestPhotos(history) {
  let left = MAX_PHOTOS;
  return history.slice().reverse().map((message) => {
    if (!message.images?.length) return message;
    const images = message.images.slice(0, left);
    left -= images.length;
    if (images.length === message.images.length) return message;
    const { images: dropped, ...rest } = message;
    return images.length ? { ...rest, images } : { ...rest, photos: dropped.length };
  }).reverse();
}

/** DOM nodes for the tree of parseMarkdown; the model's text only ever becomes text nodes. */
function renderInline(parts) {
  return parts.map((part) => {
    if (typeof part === "string") return document.createTextNode(part);
    if (part.type === "br") return el("br");
    return el(part.type, {}, renderInline(part.children));
  });
}

/** Each block takes the direction of its own text: an Arabic or Persian line reads from the right, a Dutch one beside it from the left. */
function renderMarkdown(text) {
  return parseMarkdown(text).map((block) => {
    if (block.type === "pre") return el("pre", { text: block.children[0] });
    if (block.type === "h") return el(`h${Math.min(block.level + 2, 6)}`, { dir: "auto" }, renderInline(block.children));
    if (block.type === "ul" || block.type === "ol") return el(block.type, {}, block.items.map((item) => el("li", { dir: "auto" }, renderInline(item))));
    // A table in a frame of its own that scrolls sideways on a narrow screen, so that a dose table stays a table.
    if (block.type === "table") {
      const cell = (tag, parts, column) => el(tag, { dir: "auto", class: `align-${block.align[column]}` }, renderInline(parts));
      return el("div", { class: "tablewrap" }, el("table", {}, [
        el("thead", {}, el("tr", {}, block.head.map((parts, column) => cell("th", parts, column)))),
        el("tbody", {}, block.rows.map((row) => el("tr", {}, row.map((parts, column) => cell("td", parts, column))))),
      ]));
    }
    return el("p", { dir: "auto" }, renderInline(block.children));
  });
}

/**
 * @param {object} options
 * @param {HTMLElement} options.list  where the conversation is shown
 * @param {boolean} [options.quiet]  thinking, lookups and notes of a turn go into one folded block, and the page
 *   keeps what the user and the assistant wrote, not the lookups (as a chat app does)
 * @param {object} [options.labels]  words that replace those of LABELS
 * @param {(text: string) => string} [options.shown]  what an answer looks like on the page (a page can show its own
 *   names in it); the conversation keeps the answer as the model wrote it
 * @param {(busy: boolean) => void} [options.onBusy]
 * @param {() => void} [options.onUnauthorized]  the server asked for its token
 * @param {(history: object[]) => void} [options.onChange]  the conversation grew by a question or an answer
 */
export function createChatView({ list, quiet = false, labels = {}, shown = (text) => text, onBusy = () => {}, onUnauthorized = () => {}, onChange = () => {} }) {
  const words = { ...LABELS, ...labels };
  // `documents`: the pages and documents the lookups of this conversation showed, by their path, with their title:
  // what `shown` needs to put a title where an answer writes a path.
  const view = { history: [], busy: false, documents: new Map() };
  let controller = null;
  // A turn that still runs when the page is emptied belongs to the conversation before it.
  let generation = 0;
  // Reading an answer aloud with the voices of the device (speech.js); one answer at a time.
  const reader = createReader();

  function addBubble(role, text = "") {
    const node = el("div", { class: `msg ${role}`, text });
    list.append(node);
    node.scrollIntoView({ block: "end" });
    return node;
  }

  /** A question: its photos above its text, or, for a conversation kept without them, how many there were; for a
   * question to translate, the language it goes into. */
  function addQuestion(text, images = [], photos = 0, language = null) {
    const node = addBubble("user");
    if (language) node.append(el("div", { class: "translatemark", text: `→ ${language.native}` }));
    if (images.length) node.append(el("div", { class: "photos" }, images.map((image) => el("img", { src: image, alt: words.photo }))));
    else if (photos) node.append(el("div", { class: "photomark", text: words.photos(photos) }));
    // The text in an element of its own, with the direction of its own script: the mark above it does not set it.
    if (text) node.append(el("div", { dir: "auto", text }));
    node.scrollIntoView({ block: "end" });
    return node;
  }

  /** An assistant bubble shows its text as Markdown; the raw text is kept on the node. */
  function setAnswer(bubble, text) {
    bubble.dataset.raw = text;
    bubble.replaceChildren(...renderMarkdown(shown(text)));
  }

  const callLabel = (name, args) => (name === "search_library" ? words.searched(args.source || "", args.query || "", args.pathPrefix || "")
    : name === "read_document" ? words.read(args.source || "", args.path || "", args.offset || 0)
      : name === "calculate" ? words.calculated(args.expression || "", args.timeZone || "") : `${name} ${JSON.stringify(args)}`);

  /** Under an answer: a button that reads it aloud, when the browser can; `lang`: the language of a translation. */
  function addSpeak(bubble, lang = null) {
    if (!reader.available || !bubble.isConnected || !bubble.dataset.raw) return;
    const button = el("button", { type: "button", class: "secondary small speak", text: words.readAloud });
    const remark = el("span", { class: "muted speaknote" });
    const idle = () => { button.textContent = words.readAloud; button.classList.remove("active"); };
    button.addEventListener("click", () => {
      if (button.classList.contains("active")) return reader.stop();
      const { started, missing } = reader.speak(shown(bubble.dataset.raw), idle, { lang });
      // A language without a voice on the device is said, so that a French line read by a Dutch voice is no surprise.
      remark.textContent = missing.length ? words.missingVoice(missing.map((code) => languageByCode(code)?.native || code).join(", ")) : "";
      if (started) {
        button.textContent = words.stopReading;
        button.classList.add("active");
      } else {
        button.textContent = words.noVoice;
        button.disabled = true;
        setTimeout(() => { button.disabled = false; idle(); }, 4000);
      }
    });
    bubble.after(el("div", { class: "speakrow" }, [button, remark]));
  }

  /** Under an answer: the documents the model actually opened, and (not on a quiet page) those it only saw in search results. */
  function showSources(bubble, turn) {
    const name = (item) => `${item.title || item.path}${item.path && item.title ? ` (${item.source}: ${item.path})` : ` (${item.source})`}`;
    const lines = [];
    if (turn.read?.length) lines.push(`${words.readList}: ${turn.read.map(quiet ? (item) => item.title || item.path || item.source : name).join("; ")}`);
    if (!quiet && turn.seen?.length) lines.push(`${words.seenList}: ${turn.seen.slice(0, 6).map(name).join("; ")}${turn.seen.length > 6 ? "; …" : ""}`);
    // A translation looks nothing up, and says nothing about it.
    if (!turn.looked && !turn.read?.length && !turn.translated) lines.push(words.noLookup);
    if (!lines.length) return;
    const node = el("div", { class: "msg sources muted" }, lines.map((line) => el("div", { text: line })));
    if (bubble.isConnected) bubble.after(node);
    else list.append(node);
  }

  /** Empties the page and the conversation; a turn that runs is stopped. */
  view.reset = () => {
    controller?.abort();
    reader.stop();
    generation += 1;
    view.history = [];
    view.documents = new Map();
    list.replaceChildren();
  };

  /** Shows an earlier conversation: what the user and the assistant wrote, with the documents its lookups showed. */
  view.show = (messages, documents = {}) => {
    view.reset();
    view.documents = new Map(Object.entries(documents));
    for (const message of messages) {
      const photos = message.role === "user" && Number.isInteger(message.photos) && message.photos > 0 ? message.photos : 0;
      // A question to translate and its translation keep the language they were asked for.
      const language = languageByCode(message.translate) || languageByCode(message.translated);
      if (message.role === "user") addQuestion(language ? textToTranslate(language, message.content) : message.content, [], photos, language);
      else if (message.role === "assistant" && message.content) {
        const bubble = addBubble("assistant");
        setAnswer(bubble, message.content);
        addSpeak(bubble, language?.code || null);
      } else continue;
      const kept = message.role === "user" ? (language ? { translate: language.code } : {}) : (language ? { translated: language.code } : {});
      view.history.push({ role: message.role, content: message.content, ...(photos ? { photos } : {}), ...kept });
    }
  };

  view.stop = () => controller?.abort();

  /**
   * One turn: the user's text and photos go to `url` with the conversation, and the events that come back are shown.
   * @param {string} text
   * @param {object} request
   * @param {string} request.url
   * @param {() => object} [request.headers]  headers besides the content type (a token)
   * @param {(history: object[]) => object} request.body  the request body for a conversation
   * @param {string[]} [images]  photos with the question, as data: URLs (createPhotoPicker)
   * @param {object} [options]
   * @param {object|null} [options.translate]  a language of languages.js: the question is a text to translate into it;
   *   the conversation keeps it as "Translate into …:" with the text, so that a later turn understands it
   */
  view.send = async (text, { url, headers = () => ({}), body }, images = [], { translate = null } = {}) => {
    if ((!text && !images.length) || view.busy) return;
    view.history.push({ role: "user", content: translate ? translateRequest(translate, text) : text, ...(images.length ? { images } : {}), ...(translate ? { translate: translate.code } : {}) });
    onChange(view.history);
    addQuestion(text, images, 0, translate);
    view.busy = true;
    controller = new AbortController();
    const { signal } = controller;
    const started = generation;
    onBusy(true);
    let bubble = addBubble("assistant");
    let call = null;
    let thinking = null;
    // An answer that goes through the check round: shown dimmed until the final answer replaces it.
    let draft = null;
    // On a quiet page: the one folded block of this turn, with its thinking, lookups and notes.
    let work = null;
    let lookups = 0;
    const workBlock = (status) => {
      if (!work) {
        work = el("details", { class: "call work" }, [el("summary", { text: words.working }), el("div", { class: "steps" })]);
        // The bubble of a round that only called tools is gone by the time its lookups are told.
        if (bubble.isConnected) bubble.before(work);
        else list.append(work);
      }
      if (status) work.querySelector("summary").textContent = status;
      return work.querySelector(".steps");
    };
    // A thinking model's reasoning is shown dimmed while it streams, and folded away once the answer starts.
    const think = (part) => {
      if (quiet) {
        const steps = workBlock(words.thinking);
        if (!thinking) { thinking = el("pre", { class: "thinking", text: "" }); steps.append(thinking); }
        thinking.textContent += part;
        return;
      }
      if (!thinking) {
        thinking = el("details", { class: "call thinking", open: "" }, [el("summary", { text: words.thinking }), el("pre", { text: "" })]);
        bubble.before(thinking);
      }
      thinking.querySelector("pre").textContent += part;
      thinking.scrollIntoView({ block: "end" });
    };
    const doneThinking = () => {
      if (!thinking) return;
      if (!quiet) {
        thinking.removeAttribute("open");
        thinking.querySelector("summary").textContent = words.thought;
      }
      thinking = null;
    };
    const keep = (message) => {
      if (generation !== started) return;
      // A quiet page keeps the texts only; the answer of a turn is its last message without tool calls.
      if (quiet && (message.role !== "assistant" || message.tool_calls?.length || !message.content)) return;
      view.history.push(quiet ? { role: "assistant", content: message.content } : message);
      if (message.role === "assistant" && !message.tool_calls?.length) onChange(view.history);
    };
    const handle = (event) => {
      if (event.type === "thinking") { think(event.text); }
      else if (event.type === "token") { doneThinking(); setAnswer(bubble, (bubble.dataset.raw || "") + event.text); bubble.scrollIntoView({ block: "end" }); }
      else if (event.type === "tool") {
        doneThinking();
        if (quiet) {
          lookups += 1;
          const label = callLabel(event.name, event.args || {});
          workBlock(label).append(el("div", { text: label }));
        } else {
          call = el("details", { class: "call" }, [el("summary", { text: callLabel(event.name, event.args || {}) }), el("pre", { text: "…" })]);
          list.append(call);
          call.scrollIntoView({ block: "end" });
        }
      }
      else if (event.type === "toolResult") { if (call) call.querySelector("pre").textContent = event.text; call = null; }
      else if (event.type === "draft") {
        doneThinking();
        draft = { bubble, message: event.message };
        bubble.classList.add("draft");
        bubble = addBubble("assistant");
      }
      else if (event.type === "message") {
        keep(event.message);
        // The final answer takes the place of the one that was checked.
        if (draft && event.message.role === "assistant" && !event.message.tool_calls) { draft.bubble.remove(); draft = null; }
        // A turn that only calls tools has no text; its bubble goes, and a new one follows the tool result.
        if (event.message.role === "assistant" && !bubble.textContent) bubble.remove();
        if (event.message.role === "tool") bubble = addBubble("assistant");
      }
      else if (event.type === "retry") { setAnswer(bubble, ""); }
      else if (event.type === "note") {
        doneThinking();
        if (quiet) workBlock().append(el("div", { class: "muted", text: event.text }));
        else bubble.before(el("div", { class: "msg note muted", text: event.text }));
      }
      else if (event.type === "turn") {
        showSources(bubble, event);
        // A translation: the answer is in the language the reader chose, and the conversation keeps that.
        if (event.translated) {
          const answer = view.history.findLast((message) => message.role === "assistant" && !message.tool_calls?.length);
          if (answer) { answer.translated = event.translated; onChange(view.history); }
        }
        addSpeak(bubble, event.translated || null);
        // What the lookups showed is known now: the answer is shown once more, with titles for the paths in it.
        const before = view.documents.size;
        for (const item of [...(event.read || []), ...(event.seen || [])]) if (item.path && item.title) view.documents.set(item.path, { title: item.title, source: item.source });
        if (view.documents.size > before && bubble.isConnected && bubble.dataset.raw) {
          setAnswer(bubble, bubble.dataset.raw);
          onChange(view.history);
        }
      }
      else if (event.type === "error") { addBubble("error", event.message); }
    };
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers() }, body: JSON.stringify(body(withNewestPhotos(view.history))), signal });
      if (response.status === 401) { onUnauthorized(); throw new Error(words.token); }
      if (!response.ok) {
        const answer = await response.json().catch(() => ({}));
        throw new Error((typeof answer.error === "string" ? answer.error : answer.error?.message) || words.failed(response.status));
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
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
      if (signal.aborted) { if (!bubble.textContent && bubble.isConnected) bubble.textContent = words.stopped; }
      else {
        // An answer that never began leaves no empty bubble above the message.
        if (!bubble.textContent && !draft) bubble.remove();
        addBubble("error", error.message);
      }
    } finally {
      // Stopped or failed during the check: the answer that was being checked is the answer.
      if (draft) { draft.bubble.classList.remove("draft"); keep(draft.message); if (!bubble.textContent || bubble.textContent === words.stopped) bubble.remove(); }
      if (work) work.querySelector("summary").textContent = lookups ? words.lookups(lookups) : words.thought;
      view.busy = false;
      if (controller?.signal === signal) controller = null;
      onBusy(false);
    }
  };

  return view;
}
