// The languages the chat can translate into: the code (also the voice's language for reading aloud), the name the
// model is told, and the name a reader knows it by. Shared by the server (src/chat.js) and the pages.
export const LANGUAGES = Object.freeze([
  { code: "nl", name: "Dutch", native: "Nederlands" },
  { code: "en", name: "English", native: "English" },
  { code: "de", name: "German", native: "Deutsch" },
  { code: "fr", name: "French", native: "Français" },
  { code: "es", name: "Spanish", native: "Español" },
  { code: "it", name: "Italian", native: "Italiano" },
  { code: "pt", name: "Portuguese", native: "Português" },
  { code: "pl", name: "Polish", native: "Polski" },
  { code: "uk", name: "Ukrainian", native: "Українська" },
  { code: "ru", name: "Russian", native: "Русский" },
  { code: "tr", name: "Turkish", native: "Türkçe" },
  { code: "ar", name: "Arabic", native: "العربية" },
  { code: "fa", name: "Persian", native: "فارسی" },
  { code: "ti", name: "Tigrinya", native: "ትግርኛ" },
  { code: "so", name: "Somali", native: "Soomaali" },
  { code: "zh", name: "Chinese", native: "中文" },
  { code: "ja", name: "Japanese", native: "日本語" },
]);

/** The language of a code ("es"), or null. */
export function languageByCode(code) {
  return LANGUAGES.find((language) => language.code === String(code ?? "").toLowerCase()) || null;
}

/**
 * The question of a turn that translates, as the conversation keeps it: what was asked, in words a later turn and a
 * saved conversation understand ("Translate into Spanish:" and the text).
 */
export function translateRequest(language, text) {
  return `Translate into ${language.name}:\n\n${text}`;
}

/** The text of such a question without its first line, or the whole message when it has none. */
export function textToTranslate(language, message) {
  const lead = `Translate into ${language.name}:`;
  const value = String(message ?? "");
  return value.startsWith(lead) ? value.slice(lead.length).trim() : value.trim();
}
