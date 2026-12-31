import assert from "node:assert/strict";
import test from "node:test";
import { answerLanguage, createReader, languageOf, languagesOf, speakableParts, voiceFor } from "../src/ui/speech.js";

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

test("a dose, a fraction or a word with a slash is read: only what is surely a link, a path or a file is left out", () => {
  // As measured on the owner's devices: these lost their doses.
  for (const sentence of [
    "Geef 15 mg/kg paracetamol, maximaal 4x/dag.",
    "Kinderen: 10-15 mg/kg/keer, om de 6 uur.",
    "Neem 1/2 tablet per 10 liter.",
    "Gebruik 2 mg/l vrij chloor.",
    "Bloeddruk 120/80 is normaal.",
    "Bel de huisarts/huisartsenpost.",
    "Voeg 1/2 liter toe en/of kook 5 min",
  ]) assert.deepEqual(speakableParts(sentence), [sentence]);
  assert.deepEqual(speakableParts("Koel de brandwond (manuals/first-aid.md) tien minuten, zie /kiwix/content/wiki/Burn en https://example.org/a of www.example.org."), ["Koel de brandwond tien minuten, zie en of"]);
});

test("a quote is read without its mark, a table by its cells, and only Arviro's own notes in brackets are left out", () => {
  assert.deepEqual(speakableParts("Vertaling:\n\n> Ви тут у безпеці."), ["Vertaling:", "Ви тут у безпеці."]);
  assert.deepEqual(speakableParts("| Stof | Dosis |\n|---|:---:|\n| Paracetamol | 15 mg/kg |"), ["Stof, Dosis.", "Paracetamol, 15 mg/kg."]);
  assert.deepEqual(speakableParts("[Let op: niet geven bij allergie]"), ["[Let op: niet geven bij allergie]"]);
  assert.deepEqual(speakableParts('Koel het.\n\n[Arviro did not find "x.md" among the documents searched or read in this conversation; check it before relying on it.]\n\n[The model kept writing the same words over and over and gave no answer. Try again.]'), ["Koel het."]);
});

test("the language of a paragraph goes by its script, and in the Latin script by its small words", () => {
  assert.equal(languageOf("Де найближчий лікар?", "nl"), "uk");
  assert.equal(languageOf("Где ближайший врач? Это важно.", "nl"), "ru");
  // Ukrainian with a transcription in Latin letters behind it, and a short line that both languages could write.
  assert.equal(languageOf("Ви тут у безпеці. → vi toet oe bezpetsi", "nl"), "uk");
  assert.deepEqual(languagesOf("Вода тут", "nl"), ["uk", "ru"]);
  assert.equal(languageOf("Πού είναι ο γιατρός;", "nl"), "el");
  assert.equal(languageOf("أين أقرب طبيب؟", "nl"), "ar");
  assert.equal(languageOf("نزدیک‌ترین پزشک کجاست؟", "nl"), "fa");
  assert.deepEqual(languagesOf("ሓኪም ኣበይ ኣሎ?", "nl"), ["ti", "am"]);
  assert.equal(languageOf("最近的医生在哪里", "nl"), "zh");
  assert.equal(languageOf("お医者さんはどこですか", "nl"), "ja");
  // A translation in another language of the Latin script is read in that language; the reader's language wins when
  // the small words do not tell.
  assert.equal(languageOf("¿Dónde está el médico más cercano?", "nl-NL"), "es");
  assert.equal(languageOf("Où est le médecin le plus proche ?", "nl-NL"), "fr");
  assert.equal(languageOf("Wo ist der nächste Arzt?", "nl-NL"), "de");
  assert.equal(languageOf("Where is the nearest doctor?", "nl-NL"), "en");
  assert.equal(languageOf("Waar is de dichtstbijzijnde dokter?", "nl-NL"), "nl-NL");
  assert.equal(languageOf("Vertaling in het Spaans:", "nl-NL"), "nl-NL");
  assert.equal(languageOf("Paracetamol 500 mg", "nl-NL"), "nl-NL");
  // A word in another script inside a Dutch sentence does not change the language.
  assert.equal(languageOf("Het Oekraïense woord voor brood is хліб, uitgesproken als chlib.", "nl"), "nl");
  assert.equal(languageOf("Fermez l'arrivée d'eau avant de démonter le robinet.", "nl-NL"), "fr");
  // "l" and "d" are French only with their apostrophe: "2,5–3 l p/d" is litres per person per day.
  assert.equal(languageOf("FEMA, —, 1 gallon p/d. WHO, 2,5–3 l p/d", "nl-NL"), "nl-NL");
});

test("the lines of a Dutch dose table stay Dutch: a word or a letter that another language shares does not switch the voice", () => {
  // As heard on the owner's iPhone: these were read in Italian, English, French, German or Spanish.
  for (const line of [
    "Vorm, Sterkte, Dosering per keer, Minimale tussenpoos, Max. per 24 uur.",
    "Tabletten/capsules, 500 mg, 1 of 2 stuks, min. 4 uur.",
    "> 50 kg, 1.000 mg, 3× per dag.",
    "500 mg tabletten: 1 à 2 per keer",
    "Coördinaten: 52.1, 5.3",
    "Neem 1 el siroop, max. 3 el per dag.",
  ]) assert.equal(languageOf(line, "nl-NL"), "nl-NL", line);
  // The language of the answer as a whole weighs in: a Spanish translation under a Dutch line.
  const translation = ["Vertaling in het Spaans:", "¿Dónde está el médico más cercano? Mi hijo tiene fiebre."];
  assert.equal(answerLanguage(translation, "nl-NL"), "es");
  assert.deepEqual(translation.map((line) => languageOf(line, "nl-NL", "es")), ["nl", "es"]);
  assert.equal(answerLanguage(["Geef 15 mg/kg per keer, om de 6 uur.", "Vorm, Sterkte, Dosering per keer."], "nl-NL"), null);
});

test("what stands after the sources line on the same line is read, and an escaped mark is read as the mark", () => {
  assert.deepEqual(speakableParts("Bron: offline. Geef maximaal 4 g per dag."), ["Geef maximaal 4 g per dag."]);
  assert.deepEqual(speakableParts("Dosis\\: 5 ml"), ["Dosis: 5 ml"]);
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
  assert.deepEqual(reader.speak("Vertaling:\n\nДе найближчий лікар?", () => { ended += 1; }), { started: true, missing: [] });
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
  // A short Cyrillic line goes to the Ukrainian or the Russian voice, whichever the device has.
  const russianOnly = createReader({ synth: { ...synth, getVoices: () => [{ name: "ru", lang: "ru-RU", localService: true }] }, Utterance, language: "nl-NL" });
  assert.deepEqual(russianOnly.speak("Вода тут"), { started: true, missing: [] });
  assert.equal(spoken.at(-1).voice.name, "ru");
  // No voice for the language, or nothing to read: false, and nothing is spoken.
  const before = spoken.length;
  assert.deepEqual(reader.speak("最近的医生在哪里"), { started: false, missing: ["zh"] });
  assert.deepEqual(reader.speak("```\ncode\n```"), { started: false, missing: [] });
  assert.equal(spoken.length, before);
  // A French line on a device without a French voice is not read by the Dutch voice, and that is said; the Dutch
  // line beside it is read.
  spoken.length = 0;
  assert.deepEqual(reader.speak("Fermez l'arrivée d'eau avant de démonter le robinet."), { started: false, missing: ["fr"] });
  assert.deepEqual(reader.speak("In het Frans:\n\nFermez l'arrivée d'eau avant de démonter le robinet."), { started: true, missing: ["fr"] });
  assert.deepEqual(spoken.map((utterance) => utterance.text), ["In het Frans:"]);
  // A translation into Somali, which the small words do not tell, says its language: no voice, so not read.
  assert.deepEqual(reader.speak("Biyaha karkari ka hor intaadan cabbin.", () => {}, { lang: "so" }), { started: false, missing: ["so"] });
  // A translation says its language: a short line that the small words would not tell is read in it.
  const spanish = createReader({ synth: { ...synth, getVoices: () => [{ name: "nl", lang: "nl-NL", localService: true }, { name: "es", lang: "es-ES", localService: true }] }, Utterance, language: "nl-NL" });
  spoken.length = 0;
  assert.deepEqual(spanish.speak("Cierre la llave de paso antes de que hiele.", () => {}, { lang: "es" }), { started: true, missing: [] });
  assert.equal(spoken.at(-1).voice.name, "es");
  // A browser without speech: no reader.
  assert.equal(createReader({ synth: undefined, Utterance: undefined }).available, false);
});
