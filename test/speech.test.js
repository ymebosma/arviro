import assert from "node:assert/strict";
import test from "node:test";
import { createReader, languageOf, speakableParts, voiceFor } from "../src/ui/speech.js";

test("what of an answer is read aloud: its text, without code, paths, links, notes and the sources line", () => {
  const answer = [
    "**Spoel** de wond (manuals/first-aid.md) met lauw water.",
    "- Dek haar losjes af\n- Zie https://example.com/burns",
    "```\nprint(1)\n```",
    "[The answer was cut off at chat.numPredict tokens.]",
    "Українською: Де найближчий лікар?",
    "**Bron:** manuals/first-aid.md, pagina 3",
    "Sources: First aid at home",
  ].join("\n\n");
  assert.deepEqual(speakableParts(answer), ["Spoel de wond met lauw water.", "Dek haar losjes af", "Українською: Де найближчий лікар?"]);
  assert.deepEqual(speakableParts(""), []);
});

test("the language of a paragraph goes by its script; a Latin text is read in the reader's language", () => {
  assert.equal(languageOf("Де найближчий лікар?", "nl"), "uk");
  assert.equal(languageOf("Где ближайший врач?", "nl"), "ru");
  assert.equal(languageOf("Πού είναι ο γιατρός;", "nl"), "el");
  assert.equal(languageOf("最近的医生在哪里", "nl"), "zh");
  assert.equal(languageOf("お医者さんはどこですか", "nl"), "ja");
  assert.equal(languageOf("¿Dónde está el médico?", "nl"), "nl");
  // A word in another script inside a Dutch sentence does not change the language.
  assert.equal(languageOf("Het Oekraïense woord voor brood is хліб, uitgesproken als chlib.", "nl"), "nl");
});

test("only a voice the device runs itself is used, the default one first", () => {
  const voices = [
    { name: "online", lang: "uk-UA", localService: false, default: false },
    { name: "local", lang: "uk-UA", localService: true, default: false },
    { name: "dutch", lang: "nl-NL", localService: true, default: false },
    { name: "flemish", lang: "nl_BE", localService: true, default: true },
  ];
  assert.equal(voiceFor(voices, "uk").name, "local");
  assert.equal(voiceFor(voices, "nl-NL").name, "dutch");
  assert.equal(voiceFor(voices, "nl").name, "flemish");
  assert.equal(voiceFor(voices, "es"), null);
  assert.equal(voiceFor([{ name: "online", lang: "uk-UA", localService: false }], "uk"), null);
});

test("the reader reads paragraph by paragraph in the voice of each, says so when it has none, and stops", () => {
  const spoken = [];
  let cancelled = 0;
  const synth = {
    getVoices: () => [{ name: "nl", lang: "nl-NL", localService: true }, { name: "uk", lang: "uk-UA", localService: true }],
    speak: (utterance) => spoken.push(utterance),
    cancel: () => { cancelled += 1; },
  };
  class Utterance { constructor(text) { this.text = text; } }
  const reader = createReader({ synth, Utterance, language: "nl-NL" });
  let ended = 0;
  assert.equal(reader.speak("Vertaling:\n\nДе найближчий лікар?", () => { ended += 1; }), true);
  assert.deepEqual(spoken.map((utterance) => [utterance.text, utterance.voice.name]), [["Vertaling:", "nl"], ["Де найближчий лікар?", "uk"]]);
  assert.equal(reader.speaking, true);
  spoken.at(-1).onend();
  assert.equal(ended, 1);
  assert.equal(reader.speaking, false);
  // Stopped halfway: the page is told, once.
  reader.speak("Een.\n\nTwee.", () => { ended += 1; });
  reader.stop();
  assert.equal(ended, 2);
  spoken.at(-1).onerror?.();
  assert.equal(ended, 2);
  assert.ok(cancelled >= 2);
  // No voice for the language, or nothing to read: false, and nothing is spoken.
  const before = spoken.length;
  assert.equal(reader.speak("最近的医生在哪里"), false);
  assert.equal(reader.speak("```\ncode\n```"), false);
  assert.equal(spoken.length, before);
  // A browser without speech: no reader.
  assert.equal(createReader({ synth: undefined, Utterance: undefined }).available, false);
});
