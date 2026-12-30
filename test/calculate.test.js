import assert from "node:assert/strict";
import test from "node:test";
import { calculate, formatNumber, knownTimeZone, nowNote, timeIn } from "../src/calculate.js";
import { normalizeConfig } from "../src/config.js";
import { UserInputError } from "../src/text.js";

test("calculate: arithmetic by its own parser, in the order a person expects", () => {
  const cases = [
    ["1 + 2 * 3", 7], ["(1 + 2) * 3", 9], ["2 ^ 3 ^ 2", 512], ["-2 ^ 2", -4], ["(-2) ^ 2", 4], ["10 / 4", 2.5],
    ["15% * 80", 12], ["80 * 15%", 12], ["2,5 * 4", 10], ["0.1 + 0.2", 0.30000000000000004], ["sqrt(16) + abs(-3)", 7],
    ["round(2.5 * 3.3)", 8], ["2 × 3 ÷ 4", 1.5], ["2 ** 10", 1024], ["- - 3", 3], ["pi * 2", Math.PI * 2], ["3 − 1", 2],
  ];
  for (const [expression, value] of cases) assert.equal(calculate(expression), value, expression);
  assert.equal(formatNumber(calculate("0.1 + 0.2")), "0.3");
  assert.equal(formatNumber(calculate("1 / 3")), "0.333333333333");
  assert.equal(formatNumber(calculate("2 ^ 60")), "1.15292150461e+18");
  assert.equal(formatNumber(1500), "1500");
  for (const [expression, message] of [
    ["", /Give an expression/], ["2 +", /ends too early/], ["(2 + 3", /not closed/], ["2 3", /wrong place/], ["4 / 0", /division by zero/],
    ["sqrt(-1)", /not a number/], ["process.exit(1)", /cannot be calculated/], ["foo(1)", /not known here/], ["2 & 3", /cannot be calculated/], ["sqrt 4", /needs brackets/],
    ["x".repeat(301), /too long/], [`${"(".repeat(50)}1${")".repeat(50)}`, /too many brackets/], [`${"-".repeat(60)}1`, /too many brackets/],
  ]) assert.throws(() => calculate(expression), (error) => error instanceof UserInputError && message.test(error.message), expression);
  // Linear in the length of the input, whatever it holds.
  const started = Date.now();
  for (const text of ["1+".repeat(149) + "1", "9".repeat(300), "((((((((((".repeat(3) + "1", "a".repeat(300), "1.2,3".repeat(60)]) {
    try { calculate(text); } catch {}
  }
  assert.ok(Date.now() - started < 1000);
});

test("the time in a time zone, and the line the chat gives the model", () => {
  const moment = new Date("2026-12-19T13:05:00Z");
  assert.equal(timeIn("Europe/Amsterdam", moment), "Saturday 19 December 2026, 14:05 (Europe/Amsterdam, UTC+1)");
  assert.equal(timeIn("Asia/Kolkata", moment), "Saturday 19 December 2026, 18:35 (Asia/Kolkata, UTC+5:30)");
  assert.equal(timeIn("UTC", moment), "Saturday 19 December 2026, 13:05 (UTC)");
  assert.equal(knownTimeZone("America/New_York"), true);
  assert.equal(knownTimeZone("Mars/Olympus"), false);
  assert.throws(() => timeIn("Mars/Olympus", moment), /is not a time zone/);
  assert.equal(nowNote({ now: moment, timeZone: "Europe/Amsterdam" }), "(Note from Arviro, not the user: it is now Saturday 19 December 2026, 14:05 (Europe/Amsterdam, UTC+1) on this computer.)");
  assert.equal(nowNote({ now: moment, timeZone: "Europe/Amsterdam", home: "Zwolle" }), "(Note from Arviro, not the user: it is now Saturday 19 December 2026, 14:05 (Europe/Amsterdam, UTC+1) on this computer. The user's home is Zwolle, unless the user says where they are now.)");
  // With the web on for the conversation the place is left out: the model could put it in a search that leaves the computer.
  assert.doesNotMatch(nowNote({ now: moment, timeZone: "Europe/Amsterdam", home: "Zwolle", web: true }), /Zwolle/);
});

test("chat.home: a place name of one line, or nothing", () => {
  assert.equal(normalizeConfig({ chat: { home: "  Zwolle,\n the Netherlands " } }).chat.home, "Zwolle, the Netherlands");
  assert.equal(normalizeConfig({ chat: { home: "" } }).chat.home, null);
  assert.equal(normalizeConfig({}).chat.home, null);
  assert.equal(normalizeConfig({ chat: { home: "x".repeat(200) } }).chat.home.length, 80);
});
