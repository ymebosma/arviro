// The chat page: the chat alone, for any device that can reach the server (see src/chatpage.js).
// The addresses are relative, so the same page serves /chat/ (all sources) and /public/chat/ (public sources).
// Earlier conversations are kept in this browser only; the server gets a conversation when a question is sent.
import { createChatView, el } from "./chatview.js";

const $ = (selector) => document.querySelector(selector);
const STORE = `arviro-conversations:${location.pathname}`;
const TOKEN = `arviro-chat-token:${location.pathname}`;
const MAX_CONVERSATIONS = 100;
const TITLE_CHARS = 70;

// The page's own words, in the browser's language where it is one of these.
const TEXTS = {
  en: {
    ask: "Ask something about the library…", send: "Send", stop: "Stop", newChat: "New chat", conversations: "Conversations", close: "Close", remove: "Delete",
    empty: "No earlier conversations on this device.", kept: "Earlier conversations are kept on this device only.", tokenText: "This server asks for a token.", useToken: "Use token", unreachable: "The server does not answer.",
    unlisted: (address) => `Questions cannot be asked from this address yet. The owner adds "${address}" to server.allowedHosts in the configuration of Arviro.`,
    hello: (name) => `Ask a question; ${name} looks it up in the library.`,
    web: "Also search the internet", webNote: "The questions of this conversation also go to a search service on the internet.",
    labels: {},
  },
  nl: {
    ask: "Stel een vraag over de bibliotheek…", send: "Verstuur", stop: "Stop", newChat: "Nieuw gesprek", conversations: "Gesprekken", close: "Sluiten", remove: "Verwijderen",
    empty: "Nog geen eerdere gesprekken op dit apparaat.", kept: "Eerdere gesprekken worden alleen op dit apparaat bewaard.", tokenText: "Deze server vraagt om een token.", useToken: "Gebruik token", unreachable: "De server antwoordt niet.",
    unlisted: (address) => `Vanaf dit adres kunnen nog geen vragen worden gesteld. De eigenaar zet "${address}" in server.allowedHosts in de configuratie van Arviro.`,
    hello: (name) => `Stel een vraag; ${name} zoekt het op in de bibliotheek.`,
    web: "Ook op internet zoeken", webNote: "De vragen van dit gesprek gaan ook naar een zoekdienst op internet.",
    labels: {
      thinking: "Denkt na…", thought: "Nagedacht", working: "Bezig…", stopped: "[gestopt]",
      searched: (source, query) => (source === "web" ? `Op internet gezocht: "${query}"` : `Gezocht in ${source || "de bibliotheek"}: "${query}"`),
      read: (source, path) => (source === "web" ? `Op internet gelezen: ${path}` : `Gelezen in ${source}: ${path}`),
      readList: "Gelezen", noLookup: "Bij dit antwoord is niets opgezocht in de bibliotheek.", lookups: (count) => `${count} keer opgezocht`,
      token: "Voer eerst het token van de server in.", failed: (status) => `De server antwoordde ${status}.`,
    },
  },
  de: {
    ask: "Stelle eine Frage zur Bibliothek…", send: "Senden", stop: "Stopp", newChat: "Neues Gespräch", conversations: "Gespräche", close: "Schließen", remove: "Löschen",
    empty: "Noch keine früheren Gespräche auf diesem Gerät.", kept: "Frühere Gespräche werden nur auf diesem Gerät gespeichert.", tokenText: "Dieser Server verlangt ein Token.", useToken: "Token verwenden", unreachable: "Der Server antwortet nicht.",
    unlisted: (address) => `Von dieser Adresse aus können noch keine Fragen gestellt werden. Der Besitzer trägt "${address}" in server.allowedHosts in der Konfiguration von Arviro ein.`,
    hello: (name) => `Stelle eine Frage; ${name} schlägt in der Bibliothek nach.`,
    web: "Auch im Internet suchen", webNote: "Die Fragen dieses Gesprächs gehen auch an einen Suchdienst im Internet.",
    labels: {
      thinking: "Denkt nach…", thought: "Nachgedacht", working: "Arbeitet…", stopped: "[gestoppt]",
      searched: (source, query) => (source === "web" ? `Im Internet gesucht: "${query}"` : `In ${source || "der Bibliothek"} gesucht: "${query}"`),
      read: (source, path) => (source === "web" ? `Im Internet gelesen: ${path}` : `In ${source} gelesen: ${path}`),
      readList: "Gelesen", noLookup: "Für diese Antwort wurde nichts in der Bibliothek nachgeschlagen.", lookups: (count) => `${count} Mal nachgeschlagen`,
      token: "Gib zuerst das Token des Servers ein.", failed: (status) => `Der Server antwortete mit ${status}.`,
    },
  },
  fr: {
    ask: "Posez une question sur la bibliothèque…", send: "Envoyer", stop: "Arrêter", newChat: "Nouvelle conversation", conversations: "Conversations", close: "Fermer", remove: "Supprimer",
    empty: "Pas encore de conversations sur cet appareil.", kept: "Les conversations précédentes ne sont conservées que sur cet appareil.", tokenText: "Ce serveur demande un jeton.", useToken: "Utiliser le jeton", unreachable: "Le serveur ne répond pas.",
    unlisted: (address) => `Il n'est pas encore possible de poser des questions depuis cette adresse. Le propriétaire ajoute « ${address} » à server.allowedHosts dans la configuration d'Arviro.`,
    hello: (name) => `Posez une question ; ${name} cherche dans la bibliothèque.`,
    web: "Chercher aussi sur Internet", webNote: "Les questions de cette conversation sont aussi envoyées à un service de recherche sur Internet.",
    labels: {
      thinking: "Réflexion…", thought: "Réflexion terminée", working: "En cours…", stopped: "[arrêté]",
      searched: (source, query) => (source === "web" ? `Recherche sur Internet : « ${query} »` : `Recherche dans ${source || "la bibliothèque"} : « ${query} »`),
      read: (source, path) => (source === "web" ? `Lecture sur Internet : ${path}` : `Lecture dans ${source} : ${path}`),
      readList: "Lu", noLookup: "Rien n'a été cherché dans la bibliothèque pour cette réponse.", lookups: (count) => (count === 1 ? "1 recherche" : `${count} recherches`),
      token: "Saisissez d'abord le jeton du serveur.", failed: (status) => `Le serveur a répondu ${status}.`,
    },
  },
};
const language = String(navigator.language || "").slice(0, 2).toLowerCase();
const texts = TEXTS[language] || TEXTS.en;

// Storage can be switched off or full (a private window, a small quota); the chat works without it.
const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => { try { localStorage.setItem(key, value); return true; } catch { return false; } };

// `web`: the owner has switched the web on; the switch on the page is then per conversation, and off to start with.
const state = { token: stored(TOKEN) || "", name: "Arviro", conversations: [], current: null, web: false };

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
  const messages = history.filter((message) => (message.role === "user" || message.role === "assistant") && message.content).map((message) => ({ role: message.role, content: message.content }));
  if (!messages.length) return;
  if (!state.current) {
    state.current = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: "", updated: 0, messages: [] };
    state.conversations.push(state.current);
  }
  const first = messages.find((message) => message.role === "user")?.content.replace(/\s+/g, " ").trim() || "";
  state.current.title = first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS)}…` : first;
  state.current.updated = Date.now();
  state.current.messages = messages;
  state.current.web = $("#web").checked;
  saveConversations();
}

function showHello(problem = null) {
  const node = $("#hello");
  node.textContent = problem || texts.hello(state.name);
  node.classList.toggle("bad", Boolean(problem));
  node.classList.toggle("hidden", !problem && $("#messages").children.length > 0);
}

const view = createChatView({
  list: $("#messages"),
  quiet: true,
  labels: texts.labels,
  onBusy: (busy) => {
    $("#send").classList.toggle("hidden", busy);
    $("#stop").classList.toggle("hidden", !busy);
  },
  onUnauthorized: () => $("#token-panel").classList.remove("hidden"),
  onChange: remember,
});

const headers = () => (state.token ? { authorization: `Bearer ${state.token}` } : {});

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
    showHello(info.ready ? null : info.unlisted ? texts.unlisted(info.unlisted) : info.problem);
  } catch {
    showHello(texts.unreachable);
  }
}

function send() {
  const input = $("#input");
  const text = input.value.trim();
  if (!text || view.busy) return;
  input.value = "";
  $("#hello").classList.add("hidden");
  view.send(text, { url: "api/chat", headers, body: (messages) => ({ messages, web: state.web && $("#web").checked }) });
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
  showHello();
  $("#input").focus();
}

function showList() {
  const day = (time) => new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const items = state.conversations.map((conversation) => el("li", {}, [
    el("button", { type: "button", class: "link grow", onclick: () => { state.current = conversation; view.show(conversation.messages); setWeb(conversation.web === true); $("#hello").classList.add("hidden"); $("#list").close(); } }, [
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
