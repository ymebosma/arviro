// The chat page: the chat alone, for any device that can reach the server (see src/chatpage.js).
// The addresses are relative, so the same page serves /chat/ (all sources) and /public/chat/ (public sources).
// Earlier conversations are kept in this browser only; the server gets a conversation when a question is sent.
import { createChatView, createPhotoPicker, el, LABELS } from "./chatview.js";
import { LANGUAGES, languageByCode, textToTranslate } from "./languages.js";

const $ = (selector) => document.querySelector(selector);
const STORE = `arviro-conversations:${location.pathname}`;
const TOKEN = `arviro-chat-token:${location.pathname}`;
// The language last chosen to translate into, on this device.
const TRANSLATE_TO = `arviro-translate-to:${location.pathname}`;
const MAX_CONVERSATIONS = 100;
const TITLE_CHARS = 70;
// A description of one sentence up to this length fits on its line in the list of sources.
const SHORT_DESCRIPTION = 30;
// The beginning of a description that is left off in the list: a name of at most so many characters, then
// brackets that close with a colon within so many.
const LEAD_NAME_CHARS = 60;
const LEAD_CHARS = 200;
// On a narrow screen the groups start folded, unless the whole list is this short.
const OPEN_LIST = 8;

// The page's own words, in the browser's language where it is one of these.
const TEXTS = {
  en: {
    ask: "Ask something about the library…", send: "Send", stop: "Stop", newChat: "New chat", conversations: "Conversations", close: "Close", remove: "Delete",
    empty: "No earlier conversations on this device.", kept: "Earlier conversations are kept on this device only.", tokenText: "This server asks for a token.", useToken: "Use token", unreachable: "The server does not answer.",
    unlisted: (address) => `Questions cannot be asked from this address yet. The owner adds "${address}" to server.allowedHosts in the configuration of Arviro.`,
    hello: (name) => `Ask a question; ${name} looks it up in the library.`,
    web: "Also search the internet", webNote: "The questions of this conversation also go to a search service on the internet.",
    sources: "Sources", allSources: "All sources", kinds: { documents: "Documents", book: "Books and encyclopedias", map: "Maps" }, photo: "Photo", translate: "Translate into", translateSend: "Translate", translateAsk: "Text to translate…",
    sourcesAll: (name) => `${name} searches all sources.`, sourcesSome: (name, count, total) => `${name} searches only the ${count} ticked ${count === 1 ? "source" : "sources"} of ${total}, in this conversation.`, sourcesNone: "Tick at least one source.", sourcesButton: (count, total) => (count < total ? `Sources: ${count} of ${total}` : "Sources: all"),
    labels: {},
  },
  nl: {
    ask: "Stel een vraag over de bibliotheek…", send: "Verstuur", stop: "Stop", newChat: "Nieuw gesprek", conversations: "Gesprekken", close: "Sluiten", remove: "Verwijderen",
    empty: "Nog geen eerdere gesprekken op dit apparaat.", kept: "Eerdere gesprekken worden alleen op dit apparaat bewaard.", tokenText: "Deze server vraagt om een token.", useToken: "Gebruik token", unreachable: "De server antwoordt niet.",
    unlisted: (address) => `Vanaf dit adres kunnen nog geen vragen worden gesteld. De eigenaar zet "${address}" in server.allowedHosts in de configuratie van Arviro.`,
    hello: (name) => `Stel een vraag; ${name} zoekt het op in de bibliotheek.`,
    web: "Ook op internet zoeken", webNote: "De vragen van dit gesprek gaan ook naar een zoekdienst op internet.",
    sources: "Bronnen", allSources: "Alle bronnen", kinds: { documents: "Documenten", book: "Boeken en encyclopedieën", map: "Kaarten" }, photo: "Foto", translate: "Vertaal naar", translateSend: "Vertaal", translateAsk: "Tekst om te vertalen…",
    sourcesAll: (name) => `${name} zoekt in alle bronnen.`, sourcesSome: (name, count, total) => `${name} zoekt in dit gesprek alleen in de ${count} aangevinkte ${count === 1 ? "bron" : "bronnen"} van de ${total}.`, sourcesNone: "Vink minstens één bron aan.", sourcesButton: (count, total) => (count < total ? `Bronnen: ${count} van ${total}` : "Bronnen: alle"),
    labels: {
      thinking: "Denkt na…", thought: "Nagedacht", working: "Bezig…", stopped: "[gestopt]",
      searched: (source, query) => (source === "web" ? `Op internet gezocht: "${query}"` : `Gezocht in ${source || "de bibliotheek"}: "${query}"`),
      read: (source, path) => (source === "web" ? `Op internet gelezen: ${path}` : `Gelezen in ${source}: ${path}`),
      calculated: (expression, zone) => [expression ? `Uitgerekend: ${expression}` : "", zone ? `De tijd opgezocht in ${zone}` : ""].filter(Boolean).join("; "),
      readList: "Gelezen", noLookup: "Bij dit antwoord is niets opgezocht in de bibliotheek.", lookups: (count) => `${count} keer opgezocht`,
      token: "Voer eerst het token van de server in.", failed: (status) => `De server antwoordde ${status}.`,
      photo: "Foto", removePhoto: "Foto weghalen", photos: (count) => (count === 1 ? "[foto]" : `[${count} foto's]`), photoFailed: "Deze foto kon niet worden geopend.", readAloud: "Voorlezen", stopReading: "Stop", noVoice: "Dit apparaat heeft geen stem voor deze taal.", missingVoice: (names) => `Geen stem op dit apparaat voor: ${names}.`,
    },
  },
  de: {
    ask: "Stelle eine Frage zur Bibliothek…", send: "Senden", stop: "Stopp", newChat: "Neues Gespräch", conversations: "Gespräche", close: "Schließen", remove: "Löschen",
    empty: "Noch keine früheren Gespräche auf diesem Gerät.", kept: "Frühere Gespräche werden nur auf diesem Gerät gespeichert.", tokenText: "Dieser Server verlangt ein Token.", useToken: "Token verwenden", unreachable: "Der Server antwortet nicht.",
    unlisted: (address) => `Von dieser Adresse aus können noch keine Fragen gestellt werden. Der Besitzer trägt "${address}" in server.allowedHosts in der Konfiguration von Arviro ein.`,
    hello: (name) => `Stelle eine Frage; ${name} schlägt in der Bibliothek nach.`,
    web: "Auch im Internet suchen", webNote: "Die Fragen dieses Gesprächs gehen auch an einen Suchdienst im Internet.",
    sources: "Quellen", allSources: "Alle Quellen", kinds: { documents: "Dokumente", book: "Bücher und Enzyklopädien", map: "Karten" }, photo: "Foto", translate: "Übersetzen in", translateSend: "Übersetzen", translateAsk: "Text zum Übersetzen…",
    sourcesAll: (name) => `${name} sucht in allen Quellen.`, sourcesSome: (name, count, total) => `${name} sucht in diesem Gespräch nur in ${count === 1 ? "der einen angekreuzten Quelle" : `den ${count} angekreuzten Quellen`} von ${total}.`, sourcesNone: "Kreuze mindestens eine Quelle an.", sourcesButton: (count, total) => (count < total ? `Quellen: ${count} von ${total}` : "Quellen: alle"),
    labels: {
      thinking: "Denkt nach…", thought: "Nachgedacht", working: "Arbeitet…", stopped: "[gestoppt]",
      searched: (source, query) => (source === "web" ? `Im Internet gesucht: "${query}"` : `In ${source || "der Bibliothek"} gesucht: "${query}"`),
      read: (source, path) => (source === "web" ? `Im Internet gelesen: ${path}` : `In ${source} gelesen: ${path}`),
      calculated: (expression, zone) => [expression ? `Berechnet: ${expression}` : "", zone ? `Die Uhrzeit in ${zone} nachgesehen` : ""].filter(Boolean).join("; "),
      readList: "Gelesen", noLookup: "Für diese Antwort wurde nichts in der Bibliothek nachgeschlagen.", lookups: (count) => `${count} Mal nachgeschlagen`,
      token: "Gib zuerst das Token des Servers ein.", failed: (status) => `Der Server antwortete mit ${status}.`,
      photo: "Foto", removePhoto: "Foto entfernen", photos: (count) => (count === 1 ? "[Foto]" : `[${count} Fotos]`), photoFailed: "Dieses Foto ließ sich nicht öffnen.", readAloud: "Vorlesen", stopReading: "Stopp", noVoice: "Dieses Gerät hat keine Stimme für diese Sprache.", missingVoice: (names) => `Keine Stimme auf diesem Gerät für: ${names}.`,
    },
  },
  fr: {
    ask: "Posez une question sur la bibliothèque…", send: "Envoyer", stop: "Arrêter", newChat: "Nouvelle conversation", conversations: "Conversations", close: "Fermer", remove: "Supprimer",
    empty: "Pas encore de conversations sur cet appareil.", kept: "Les conversations précédentes ne sont conservées que sur cet appareil.", tokenText: "Ce serveur demande un jeton.", useToken: "Utiliser le jeton", unreachable: "Le serveur ne répond pas.",
    unlisted: (address) => `Il n'est pas encore possible de poser des questions depuis cette adresse. Le propriétaire ajoute « ${address} » à server.allowedHosts dans la configuration d'Arviro.`,
    hello: (name) => `Posez une question ; ${name} cherche dans la bibliothèque.`,
    web: "Chercher aussi sur Internet", webNote: "Les questions de cette conversation sont aussi envoyées à un service de recherche sur Internet.",
    sources: "Sources", allSources: "Toutes les sources", kinds: { documents: "Documents", book: "Livres et encyclopédies", map: "Cartes" }, photo: "Photo", translate: "Traduire en", translateSend: "Traduire", translateAsk: "Texte à traduire…",
    sourcesAll: (name) => `${name} cherche dans toutes les sources.`, sourcesSome: (name, count, total) => `Dans cette conversation, ${name} ne cherche que dans ${count === 1 ? "la source cochée" : `les ${count} sources cochées`} sur ${total}.`, sourcesNone: "Cochez au moins une source.", sourcesButton: (count, total) => (count < total ? `Sources : ${count} sur ${total}` : "Sources : toutes"),
    labels: {
      thinking: "Réflexion…", thought: "Réflexion terminée", working: "En cours…", stopped: "[arrêté]",
      searched: (source, query) => (source === "web" ? `Recherche sur Internet : « ${query} »` : `Recherche dans ${source || "la bibliothèque"} : « ${query} »`),
      read: (source, path) => (source === "web" ? `Lecture sur Internet : ${path}` : `Lecture dans ${source} : ${path}`),
      calculated: (expression, zone) => [expression ? `Calcul : ${expression}` : "", zone ? `Heure consultée pour ${zone}` : ""].filter(Boolean).join(" ; "),
      readList: "Lu", noLookup: "Rien n'a été cherché dans la bibliothèque pour cette réponse.", lookups: (count) => (count === 1 ? "1 recherche" : `${count} recherches`),
      token: "Saisissez d'abord le jeton du serveur.", failed: (status) => `Le serveur a répondu ${status}.`,
      photo: "Photo", removePhoto: "Retirer la photo", photos: (count) => (count === 1 ? "[photo]" : `[${count} photos]`), photoFailed: "Impossible d'ouvrir cette photo.", readAloud: "Lire à voix haute", stopReading: "Arrêter", noVoice: "Cet appareil n'a pas de voix pour cette langue.", missingVoice: (names) => `Pas de voix sur cet appareil pour : ${names}.`,
    },
  },
};
const language = String(navigator.language || "").slice(0, 2).toLowerCase();
const texts = TEXTS[language] || TEXTS.en;

// Storage can be switched off or full (a private window, a small quota); the chat works without it.
const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => { try { localStorage.setItem(key, value); return true; } catch { return false; } };

// `web`: the owner has switched the web on; the switch on the page is then per conversation, and off to start with.
// `sources`: the sources of the library, as the server names them; the ticks on the page are per conversation, and
// all of them to start with.
const state = { token: stored(TOKEN) || "", name: "Arviro", conversations: [], current: null, web: false, sources: [], groups: [] };

function loadConversations() {
  try {
    const list = JSON.parse(stored(STORE) || "[]");
    return Array.isArray(list) ? list.filter((item) => item && typeof item.id === "string" && Array.isArray(item.messages)) : [];
  } catch { return []; }
}

/** Writes the list; when it does not fit, the oldest conversations go until it does. */
function saveConversations() {
  state.conversations.sort((a, b) => b.updated - a.updated);
  state.conversations.length = Math.min(state.conversations.length, MAX_CONVERSATIONS);
  while (!store(STORE, JSON.stringify(state.conversations)) && state.conversations.length > 1) state.conversations.pop();
}

/** The conversation on the page, kept under its first question as a title. */
function remember(history) {
  // A photo is not kept on the device: it would soon fill the browser's storage. The question says how many it had.
  const photosOf = (message) => (message.role === "user" ? message.images?.length || message.photos || 0 : 0);
  const messages = history.filter((message) => (message.role === "user" || message.role === "assistant") && (message.content || photosOf(message)))
    .map((message) => ({ role: message.role, content: message.content || "", ...(photosOf(message) ? { photos: photosOf(message) } : {}), ...(message.translate ? { translate: message.translate } : {}), ...(message.translated ? { translated: message.translated } : {}) }));
  if (!messages.length) return;
  if (!state.current) {
    state.current = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: "", updated: 0, messages: [] };
    state.conversations.push(state.current);
  }
  // A question to translate is listed by its language and its text, not by the words the model gets in front of it.
  const opening = messages.find((message) => message.role === "user");
  const into = languageByCode(opening?.translate);
  const first = (into ? `→ ${into.native}: ${textToTranslate(into, opening.content)}` : opening?.content || "").replace(/\s+/g, " ").trim() || labels.photos(1);
  state.current.title = first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS)}…` : first;
  state.current.updated = Date.now();
  state.current.messages = messages;
  state.current.web = $("#web").checked;
  // The titles of the pages its lookups showed, so that the conversation reads the same when it is opened again.
  const titles = [...view.documents].slice(-MAX_TITLES);
  if (titles.length) state.current.titles = Object.fromEntries(titles);
  // The sources of the conversation, when some are left out.
  const chosen = chosenSources();
  if (chosen.length < state.sources.length) state.current.sources = chosen;
  else delete state.current.sources;
  saveConversations();
}

function showHello(problem = null) {
  const node = $("#hello");
  node.textContent = problem || texts.hello(state.name);
  node.classList.toggle("bad", Boolean(problem));
  node.classList.toggle("hidden", !problem && $("#messages").children.length > 0);
}

// What a reader knows a source by: the owner's name for it, with the language of a book, as on the list.
const readerName = (id) => {
  const source = id === "web" ? null : state.sources.find((item) => item.id === id);
  return source?.name ? `${source.name}${source.language ? ` (${source.language})` : ""}` : id;
};
const baseLabels = { ...LABELS, ...texts.labels };
const labels = { ...baseLabels, searched: (source, ...rest) => baseLabels.searched(readerName(source), ...rest), read: (source, ...rest) => baseLabels.read(readerName(source), ...rest) };

// What cannot stand right before or after a name that is to be replaced: then it is a piece of something longer.
const PART_OF_A_NAME = /[A-Za-z0-9_\/.:%-]/;

/** `text` with `name` where `piece` stands by itself (also written as code); one pass. */
function replaceStanding(text, piece, name) {
  if (!text.includes(piece)) return text;
  const pieces = [];
  let from = 0;
  for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + piece.length)) {
    if (at < from) continue;
    const before = text[at - 1] || " ";
    const after = text[at + piece.length] || " ";
    // A full stop or a colon that ends the sentence or the label is not a part of it: "Searched in book_en_all: ...".
    const closes = (after === "." || after === ":") && !PART_OF_A_NAME.test(text[at + piece.length + 1] || " ");
    if (PART_OF_A_NAME.test(before) || (PART_OF_A_NAME.test(after) && !closes)) continue;
    // Written as code (`piece`) it is a name like any other on the page.
    const asCode = before === "`" && after === "`" && at - 1 >= from;
    pieces.push(text.slice(from, asCode ? at - 1 : at), name);
    from = at + piece.length + (asCode ? 1 : 0);
  }
  pieces.push(text.slice(from));
  return pieces.join("");
}

/**
 * An answer as a reader sees it. The model writes what the tools give it: the link of an article in a book
 * ("/kiwix/content/<book>/Cookbook%3ABread") and the id of a source. The page shows the title of the article where
 * its link stands, whole or as its last part, and the reader's name of a source where its id stands; the
 * conversation keeps the answer as the model wrote it.
 * - A link only of a page that a lookup of this conversation showed, in a book (the path of a document of the
 *   owner's own is a file he knows).
 * - An id only when it cannot be an ordinary word: it has an underscore, a digit or a hyphen.
 */
function shownAnswer(text) {
  let result = text;
  const books = new Set(state.sources.filter((source) => source.kind === "book").map((source) => source.id));
  for (const [link, page] of [...view.documents].filter(([, item]) => books.has(item.source)).sort(([a], [b]) => b.length - a.length).slice(0, MAX_TITLES)) {
    result = replaceStanding(result, link, page.title);
    // The last part alone, as the model writes it or with its escapes undone: only when it is plainly a link's
    // part ("Cookbook%3ABread", "Sourdough_Starter"), not a word.
    const last = link.slice(link.lastIndexOf("/") + 1);
    let plain = last;
    try { plain = decodeURIComponent(last); } catch {}
    for (const part of new Set([last, plain])) if (part.length >= MIN_LINK_PART && (part.includes("%") || part.includes("_") || part.includes(":"))) result = replaceStanding(result, part, page.title);
  }
  for (const source of state.sources) {
    if (source.name && /[_0-9-]/.test(source.id)) result = replaceStanding(result, source.id, readerName(source.id));
  }
  return result;
}
// The titles of at most so many pages are looked for in an answer, and a link's last part of at least so many characters.
const MAX_TITLES = 200;
const MIN_LINK_PART = 6;

const view = createChatView({
  list: $("#messages"),
  quiet: true,
  labels,
  shown: (text) => shownAnswer(text),
  onBusy: (busy) => {
    $("#send").classList.toggle("hidden", busy);
    $("#stop").classList.toggle("hidden", !busy);
  },
  onUnauthorized: () => $("#token-panel").classList.remove("hidden"),
  onChange: remember,
});

const headers = () => (state.token ? { authorization: `Bearer ${state.token}` } : {});
const photos = createPhotoPicker({ button: $("#photo"), input: $("#photo-input"), strip: $("#photos"), labels, onError: (message) => showHello(message) });

/** The assistant's name, and whether the chat can answer; a server with a token asks for it here. */
async function loadInfo() {
  try {
    const response = await fetch("api/info", { headers: headers() });
    if (response.status === 401) return $("#token-panel").classList.remove("hidden");
    if (!response.ok) return showHello(texts.unreachable);
    const info = await response.json();
    $("#token-panel").classList.add("hidden");
    state.name = info.name || state.name;
    state.web = info.web === true;
    $("#web-row").classList.toggle("hidden", !state.web);
    if (!state.web) setWeb(false);
    $("#name").textContent = state.name;
    document.title = state.name;
    state.sources = Array.isArray(info.sources) ? info.sources.filter((source) => source && typeof source.id === "string") : [];
    state.groups = Array.isArray(info.groups) ? info.groups.filter((group) => typeof group === "string") : [];
    showSources(state.current?.sources);
    showHello(info.ready ? null : info.unlisted ? texts.unlisted(info.unlisted) : info.problem);
  } catch {
    showHello(texts.unreachable);
  }
}

function send() {
  const input = $("#input");
  const text = input.value.trim();
  if ((!text && !photos.count) || view.busy) return;
  input.value = "";
  $("#hello").classList.add("hidden");
  // With every source ticked nothing is said about sources: the conversation is not limited.
  const chosen = chosenSources();
  const limited = chosen.length < state.sources.length;
  // With "Translate into" ticked the question is a text to translate, into the chosen language, and nothing else.
  const translate = $("#translate").checked ? languageByCode($("#translate-to").value) : null;
  view.send(text, { url: "api/chat", headers, body: (messages) => ({ messages, web: state.web && $("#web").checked, ...(limited ? { sources: chosen } : {}), ...(translate ? { translate: translate.code } : {}) }) }, photos.take(), { translate });
}

/** The ids of the ticked sources. */
function chosenSources() {
  return [...document.querySelectorAll("#sources-list input.sourcebox:checked")].map((box) => box.value);
}

/** What the ticks mean, in words; the button of a narrow screen, above the question, says how many are ticked. */
function describeSources() {
  const chosen = chosenSources().length;
  const total = state.sources.length;
  const note = $("#sources-note");
  note.textContent = chosen === 0 ? texts.sourcesNone : chosen < total ? texts.sourcesSome(state.name, chosen, total) : texts.sourcesAll(state.name);
  note.classList.toggle("bad", chosen === 0);
  note.classList.toggle("muted", chosen !== 0);
  $("#sources-all").checked = chosen === total;
  $("#sources-all").indeterminate = chosen > 0 && chosen < total;
  $("#sources-open").textContent = texts.sourcesButton(chosen, total);
  // Each group says how many of its sources are ticked, and its own tick follows them.
  for (const group of document.querySelectorAll("#sources-list .sourcegroup")) {
    const boxes = [...group.querySelectorAll("input.sourcebox")];
    const ticked = boxes.filter((box) => box.checked).length;
    const all = group.querySelector("input.groupbox");
    all.checked = ticked === boxes.length;
    all.indeterminate = ticked > 0 && ticked < boxes.length;
    group.querySelector(".count").textContent = ticked === boxes.length ? String(boxes.length) : `${ticked}/${boxes.length}`;
  }
  $("#send").disabled = total > 0 && chosen === 0;
}

/**
 * A description without a beginning that only names the source again with advice for the assistant in brackets:
 * "Cooking Q&A (offline, in English; search with English words): questions and answers about ..." begins at "questions".
 */
function withoutLead(text) {
  const open = text.indexOf("(");
  const close = open < 0 || open > LEAD_NAME_CHARS ? -1 : text.indexOf("):", open);
  if (close < 0 || close > LEAD_CHARS) return text;
  const rest = text.slice(close + 2).trim();
  return rest ? rest[0].toUpperCase() + rest.slice(1) : text;
}

/** A description as its first sentence and what follows it. */
function firstSentence(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  const ends = [". ", "! ", "? "].map((mark) => clean.indexOf(mark)).filter((at) => at >= 0);
  const end = ends.length ? Math.min(...ends) + 1 : clean.length;
  return [clean.slice(0, end), clean.slice(end).trim()];
}

/** One source of the list: its tick, the name a reader knows it by and a line about it. */
function sourceRow(wanted, source) {
  const box = el("input", { type: "checkbox", class: "sourcebox", value: source.id });
  box.checked = !wanted || wanted.has(source.id);
  box.addEventListener("change", describeSources);
  // The owner's name for readers where there is one; the id, which the assistant uses, is then a hint.
  const shown = source.name || source.id;
  const name = el("label", { title: source.id }, [box, el("span", { class: "sourcename", text: source.language ? `${shown} (${source.language})` : shown })]);
  // The owner's line about it is all a reader needs. Without one: the description, which is written for the
  // assistant and can be long, as its first sentence on one line with the rest behind it.
  if (source.about) return el("div", { class: "source" }, [name, el("div", { class: "sourcemore about muted", text: source.about })]);
  const [first, rest] = firstSentence(withoutLead(source.description || ""));
  if (!first) return el("div", { class: "source" }, [name]);
  // A short one needs nothing to open.
  const about = rest || first.length > SHORT_DESCRIPTION
    ? el("details", { class: "sourcemore muted" }, rest ? [el("summary", { text: first }), el("p", { text: rest })] : [el("summary", { text: first })])
    : el("div", { class: "sourcemore plain muted", text: first });
  return el("div", { class: "source" }, [name, about]);
}

/**
 * The list of sources in groups (the owner's, or else by kind), with the ticks of a conversation (`chosen`: ids,
 * or nothing for all). A group has a tick of its own and can be folded.
 */
function showSources(chosen = null) {
  const wanted = Array.isArray(chosen) ? new Set(chosen) : null;
  // The owner's groups in his order, then what has no group, by kind.
  const groups = [
    ...state.groups.map((group) => [group, state.sources.filter((source) => source.group === group)]),
    ...["documents", "book", "map"].map((kind) => [texts.kinds[kind], state.sources.filter((source) => !state.groups.includes(source.group) && source.kind === kind)]),
  ].filter(([, items]) => items.length);
  // A group that was opened or folded stays so; otherwise all are open where there is room for the whole list.
  const folded = new Map([...document.querySelectorAll("#sources-list .sourcegroup")].map((node) => [node.dataset.group, node.open]));
  const roomy = matchMedia("(min-width: 1000px)").matches || state.sources.length <= OPEN_LIST;
  $("#sources-list").replaceChildren(...groups.map(([title, items]) => {
    const all = el("input", { type: "checkbox", class: "groupbox", "aria-label": title });
    all.addEventListener("change", () => {
      for (const box of group.querySelectorAll("input.sourcebox")) box.checked = all.checked;
      describeSources();
    });
    const group = el("details", { class: "sourcegroup" }, [
      el("summary", {}, [all, el("span", { text: title }), el("span", { class: "count muted" })]),
      ...items.map(sourceRow.bind(null, wanted)),
    ]);
    group.dataset.group = title;
    group.open = folded.has(title) ? folded.get(title) : roomy;
    return group;
  }));
  // With one source there is nothing to choose.
  const choice = state.sources.length > 1;
  $("#sources").classList.toggle("hidden", !choice);
  $("#sources-open").classList.toggle("hidden", !choice);
  describeSources();
}

/** The switch to translate: the button and the question box say what a question then is. */
function setTranslate(on) {
  $("#translate").checked = Boolean(on);
  $("#send").textContent = on ? texts.translateSend : texts.send;
  $("#input").placeholder = on ? texts.translateAsk : texts.ask;
}

/** The switch of the conversation on the page, and the line that says what it means. */
function setWeb(on) {
  $("#web").checked = Boolean(on) && state.web;
  $("#web-note").classList.toggle("hidden", !$("#web").checked);
}

function newChat() {
  view.reset();
  state.current = null;
  setWeb(false);
  setTranslate(false);
  showSources();
  showHello();
  $("#input").focus();
}

function showList() {
  const day = (time) => new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const items = state.conversations.map((conversation) => el("li", {}, [
    el("button", { type: "button", class: "link grow", onclick: () => { state.current = conversation; view.show(conversation.messages, conversation.titles && typeof conversation.titles === "object" ? conversation.titles : {}); setWeb(conversation.web === true); setTranslate(false); showSources(conversation.sources); $("#hello").classList.add("hidden"); $("#list").close(); } }, [
      el("span", { text: conversation.title || "…" }), el("span", { class: "muted", text: ` ${day(conversation.updated)}` }),
    ]),
    el("button", { type: "button", class: "secondary small", text: texts.remove, onclick: () => {
      state.conversations = state.conversations.filter((item) => item !== conversation);
      if (state.current === conversation) newChat();
      saveConversations();
      showList();
    } }),
  ]));
  $("#list-items").replaceChildren(...(items.length ? items : [el("li", { class: "muted", text: texts.empty })]));
  if (!$("#list").open) $("#list").showModal();
}

function init() {
  document.documentElement.lang = TEXTS[language] ? language : "en";
  for (const node of document.querySelectorAll("[data-text]")) node.textContent = texts[node.dataset.text];
  for (const node of document.querySelectorAll("[data-placeholder]")) node.placeholder = texts[node.dataset.placeholder];
  state.conversations = loadConversations();
  $("#form").addEventListener("submit", (event) => { event.preventDefault(); send(); });
  $("#input").addEventListener("keydown", (event) => {
    // Enter sends on a keyboard; on a touch screen it is a new line and the button sends.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) { event.preventDefault(); send(); }
  });
  $("#stop").addEventListener("click", () => view.stop());
  $("#new").addEventListener("click", newChat);
  $("#web").addEventListener("change", () => setWeb($("#web").checked));
  // The languages to translate into, by the names their speakers know them by; the last one chosen comes back.
  const first = stored(TRANSLATE_TO);
  $("#translate-to").replaceChildren(...LANGUAGES.map((item) => el("option", { value: item.code, text: item.native })));
  $("#translate-to").value = languageByCode(first)?.code || (language === "en" ? "nl" : "en");
  $("#translate-to").addEventListener("change", () => { store(TRANSLATE_TO, $("#translate-to").value); setTranslate(true); });
  $("#translate").addEventListener("change", () => setTranslate($("#translate").checked));
  $("#sources-all").addEventListener("change", () => {
    for (const box of document.querySelectorAll("#sources-list input.sourcebox")) box.checked = $("#sources-all").checked;
    describeSources();
  });
  // On a narrow screen the sources are a panel over the chat.
  $("#sources-open").addEventListener("click", () => {
    document.body.classList.add("sources-open");
    $("#sources").scrollTop = 0;
  });
  $("#sources-close").addEventListener("click", () => document.body.classList.remove("sources-open"));
  $("#list-open").addEventListener("click", showList);
  $("#list-close").addEventListener("click", () => $("#list").close());
  $("#token-form").addEventListener("submit", (event) => {
    event.preventDefault();
    state.token = $("#token-input").value.trim();
    store(TOKEN, state.token);
    loadInfo();
  });
  showHello();
  loadInfo();
}

init();
