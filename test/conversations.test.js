import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { createArviro } from "../src/arviro.js";
import { rememberNote } from "../src/chat.js";
import { createMemory, renderConversation, STATE_DIR, titleOf, turnsOf } from "../src/conversations.js";
import { createEmbedder } from "../src/embeddings.js";
import { runEval } from "../src/eval.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { buildIndex } from "../src/indexer.js";
import { fixtureConfig, makeFixture, takeDateNote, TINY_PNG } from "./helpers.js";

const fixture = makeFixture();
const memoryDir = path.join(fixture.root, "memory");
const sharedDir = path.join(fixture.root, "shared");
const logged = [];
let ollama;

/** The fixture with two more sources: "memory" (private) and "shared" (public), and what is remembered where. */
function configWith(remember, extra = {}) {
  return fixtureConfig(fixture, {
    sources: {
      library: { path: fixture.library, description: "Test library" },
      wiki: { path: fixture.wiki, description: "Private notes", private: true },
      memory: { path: memoryDir, description: "Earlier conversations of the owner", private: true },
      shared: { path: sharedDir, description: "Earlier conversations of everyone" },
    },
    chat: { url: ollama?.url(), model: "chatty:latest", systemPrompt: path.join(fixture.root, "prompt.md"), assistantName: "Bieb", check: "off", ...(remember ? { remember } : {}) },
    ...extra,
  });
}

/** The documents in a folder, without the hidden state. */
const documents = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => !name.startsWith(".")).sort() : []);
const text = (folder, name) => fs.readFileSync(path.join(folder, name), "utf8");
function empty(...folders) {
  for (const folder of folders) {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder, { recursive: true });
  }
}
const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });

/** A memory on a configuration, without a server. */
function memoryFor(config) {
  const lines = [];
  const memory = createMemory({ getArviro: () => ({ config }), log: (line) => lines.push(line), indexDelayMs: 5 });
  /** Save one turn: the conversation so far, and the answer the chat gave. */
  const turn = (messages, answer, scope = "all") => {
    const opened = memory.open(messages, scope);
    opened?.save(answer);
    return opened;
  };
  return { memory, turn, lines };
}

/**
 * A stand-in for Ollama. "hello" is answered at once. Anything else is searched for, in the source the user names
 * between brackets ("[memory]", "[shared]", else the library), and answered with what the search gave.
 */
function startFakeOllama() {
  const chats = [];
  const node = http.createServer((req, res) => {
    if (req.url === "/api/tags") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ models: [{ name: "chatty:latest" }] })); }
    if (req.url !== "/api/chat") { res.writeHead(404); return res.end(); }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = takeDateNote(JSON.parse(body));
      chats.push(request);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const last = request.messages.at(-1);
      const line = (message, done = false) => res.write(`${JSON.stringify({ model: request.model, message, done })}\n`);
      const finish = () => { line({ role: "assistant", content: "" }, true); res.end(); };
      const said = String(last.content || "");
      if (last.role === "user" && said.startsWith("hello")) { line({ role: "assistant", content: "Hello! What do you want to know?" }); return finish(); }
      if (last.role === "user") {
        const source = said.includes("[memory]") ? "memory" : said.includes("[shared]") ? "shared" : "library";
        line({ role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: { source, query: said.replace(/\[\w+\]/g, "").trim() } } }] });
        return finish();
      }
      const results = (() => { try { return JSON.parse(said); } catch { return null; } })();
      line({ role: "assistant", content: results ? `Found ${results.results.length}: ${results.results.map((item) => `${item.kind} ${item.read.path}`).join(", ") || "nothing"}. ${results.results[0]?.excerpt.slice(0, 300) ?? ""}` : `Tool said: ${said.slice(0, 300)}` });
      finish();
    });
  });
  return { node, chats, start: () => new Promise((resolve) => node.listen(0, "127.0.0.1", resolve)), url: () => `http://127.0.0.1:${node.address().port}` };
}

async function startServer(remember) {
  const config = configWith(remember);
  const application = createArviro(config);
  const started = await startHttpServer(application, { guard: createGuard(), version: "9.9.9", log: (line) => logged.push(line) });
  return { ...started, config, close: async () => { await started.memory.settled(); await started.close(); application.close(); } };
}

/** One request to a chat endpoint; returns the answer. */
async function ask(server, route, messages, headers = {}) {
  const response = await fetch(`${server.url}${route}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ messages }) });
  assert.equal(response.status, 200);
  return (await response.json()).choices[0].message.content;
}

before(async () => {
  fs.writeFileSync(path.join(fixture.root, "prompt.md"), "You are {{assistantName}}, the test assistant.\n");
  empty(memoryDir, sharedDir);
  ollama = startFakeOllama();
  await ollama.start();
  const config = configWith({ all: "memory", public: "shared" });
  await buildIndex(config, createEmbedder(config.embedding));
});
after(() => {
  ollama.node.close();
  ollama.node.closeAllConnections();
  fixture.cleanup();
});

test("a turn is saved as a document, and the next turn of the conversation goes into the same document", async () => {
  empty(memoryDir, sharedDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  const first = turn([user("How many watts does the heater in the shed use?")], "The heater in the shed uses 1500 W.");
  assert.deepEqual(first.exclude, []);
  const [name] = documents(memoryDir);
  assert.match(name, /^\d{4}-\d{2}-\d{2}-how-many-watts-does-the-heater-in-the-shed-use-[0-9a-f]{16}\.md$/);
  const saved = text(memoryDir, name);
  assert.match(saved, /^# How many watts does the heater in the shed use\?\n\nA conversation with Bieb, saved by Arviro; started \d{4}-\d{2}-\d{2} \d{2}:\d{2}\. /);
  assert.match(saved, /An earlier answer of the assistant is not proof/);
  assert.match(saved, /## Question \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\)\n\nHow many watts does the heater in the shed use\?\n\n## Answer \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\)\n\nThe heater in the shed uses 1500 W\.\n$/);
  // What is needed to recognise the conversation is kept out of sight of the index and the reader.
  assert.deepEqual(fs.readdirSync(memoryDir).filter((entry) => entry.startsWith(".")), [STATE_DIR]);

  // The chat app sends the answer back with other line ends and spaces: still the same conversation.
  const second = turn([user("How many watts does the heater in the shed use?"), assistant("The heater in the shed  uses 1500 W.\r\n"), user("And the lamp?")], "The lamp uses 9 W.");
  assert.deepEqual(second.exclude, [{ source: "memory", path: name }]);
  assert.deepEqual(documents(memoryDir), [name]);
  const grown = text(memoryDir, name);
  // The first turn keeps the time it was saved with.
  assert.ok(grown.startsWith(saved.slice(0, saved.indexOf("## Answer") + 30)));
  assert.match(grown, /## Question \([^)]+\)\n\nAnd the lamp\?\n\n## Answer \([^)]+\)\n\nThe lamp uses 9 W\.\n$/);
  await memory.settled();
});

test("a photo is not saved: the question says that one came with it, and the conversation goes on without it", async () => {
  empty(memoryDir, sharedDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  turn([{ role: "user", content: "How do I treat this wound?", images: [TINY_PNG] }], "Rinse it with clean water.");
  const [name] = documents(memoryDir);
  const saved = text(memoryDir, name);
  assert.match(saved, /## Question \([^)]+\)\n\n\[photo\]\n\nHow do I treat this wound\?\n\n## Answer/);
  // Nothing of the picture, in the document or in the hidden state.
  const state = fs.readdirSync(path.join(memoryDir, STATE_DIR)).map((file) => fs.readFileSync(path.join(memoryDir, STATE_DIR, file), "utf8")).join("");
  assert.ok(!saved.includes(TINY_PNG.slice(0, 40)) && !state.includes(TINY_PNG.slice(0, 40)));
  // The page keeps no photo of an earlier conversation: sent again without it, it is still the same conversation.
  turn([user("How do I treat this wound?"), assistant("Rinse it with clean water."), user("For how long?")], "For five minutes.");
  assert.deepEqual(documents(memoryDir), [name]);
  // A photo without words.
  turn([{ role: "user", content: "", images: [TINY_PNG] }], "That is a splinter.");
  assert.equal(documents(memoryDir).length, 2);
  assert.ok(documents(memoryDir).some((file) => /\[photo\]\n\n## Answer[^\n]*\n\nThat is a splinter\./.test(text(memoryDir, file))));
  await memory.settled();
});

test("the last answer asked again, or the last question edited, replaces the last turn", async () => {
  empty(memoryDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  const start = [user("Where is the main water valve?"), assistant("In the meter cupboard, on the left.")];
  turn([start[0]], "In the meter cupboard, on the left.");
  turn([...start, user("And the gas valve?")], "Next to the boiler.");
  turn([...start, user("And the gas valve?")], "Under the stairs, behind the hatch.");
  assert.equal(documents(memoryDir).length, 1);
  let saved = text(memoryDir, documents(memoryDir)[0]);
  assert.ok(saved.includes("Under the stairs, behind the hatch.") && !saved.includes("Next to the boiler."));
  turn([...start, user("And the electricity meter?")], "In the hall.");
  assert.equal(documents(memoryDir).length, 1);
  saved = text(memoryDir, documents(memoryDir)[0]);
  assert.ok(saved.includes("And the electricity meter?") && !saved.includes("And the gas valve?"));
  // The conversation goes on from the turn that stands.
  turn([...start, user("And the electricity meter?"), assistant("In the hall."), user("Thanks, anything else?")], "No, that is all.");
  assert.equal(documents(memoryDir).length, 1);
  assert.equal(text(memoryDir, documents(memoryDir)[0]).match(/^## Question/gm).length, 3);
  await memory.settled();
});

test("a first answer that is the same for another question starts a document of its own", async () => {
  empty(memoryDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  const greeting = "Hello! What do you want to know?";
  turn([user("hello")], greeting);
  turn([user("hello"), assistant(greeting), user("The alarm of the freezer beeps.")], "Close the door and wait ten minutes.");
  // Someone else greets in other words and gets the same answer.
  turn([user("good morning")], greeting);
  assert.equal(documents(memoryDir).length, 2);
  turn([user("good morning"), assistant(greeting), user("How do I descale the kettle?")], "Boil it with vinegar and rinse.");
  assert.equal(documents(memoryDir).length, 2);
  const [one, two] = documents(memoryDir).map((name) => text(memoryDir, name));
  const freezer = one.includes("freezer") ? one : two;
  const kettle = one.includes("kettle") ? one : two;
  assert.ok(freezer.includes("Close the door") && !freezer.includes("vinegar"));
  assert.ok(kettle.includes("vinegar") && kettle.includes("good morning") && !kettle.includes("Close the door"));
  // The same greeting and the same answer once more: a third conversation, which must not take the place of the first.
  turn([user("hello")], greeting);
  turn([user("hello"), assistant(greeting), user("What is the code of the bike lock?")], "That is not in the library.");
  assert.equal(documents(memoryDir).length, 3);
  assert.ok(documents(memoryDir).some((name) => text(memoryDir, name).includes("Close the door")));
  await memory.settled();
});

test("material an app puts in front of a message does not make it another conversation; a long message is saved as its start and end", async () => {
  empty(memoryDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  const web = `### Task: answer from the context.\n<context>\n${"A page from the web about weather. ".repeat(600)}\n</context>\n`;
  turn([user(`${web}Will it freeze tonight in Gouda?`)], "Yes, minus two degrees.");
  const [name] = documents(memoryDir);
  // The question is at the end of a long message: it gives the title and the file name.
  assert.match(name, /-will-it-freeze-tonight-in-gouda-/);
  let saved = text(memoryDir, name);
  assert.match(saved, /\[… \d+ characters left out …\]/);
  assert.ok(saved.length < 8000 && saved.includes("Will it freeze tonight in Gouda?"));
  // In the next request the app sends the first message as the user typed it, and puts web results in front of the new one.
  turn([user("Will it freeze tonight in Gouda?"), assistant("Yes, minus two degrees."), user(`${web}And tomorrow?`)], "No, four degrees.");
  assert.deepEqual(documents(memoryDir), [name]);
  // The last answer asked again, with other web results in front of the question.
  turn([user("Will it freeze tonight in Gouda?"), assistant("Yes, minus two degrees."), user(`${web.replace("weather", "the forecast")}And tomorrow?`)], "No, five degrees.");
  assert.deepEqual(documents(memoryDir), [name]);
  saved = text(memoryDir, name);
  assert.match(saved, /## Question \([^)]+\)\n\nWill it freeze tonight in Gouda\?\n/);
  assert.ok(saved.includes("No, five degrees.") && !saved.includes("No, four degrees."));
  await memory.settled();
});

test("a conversation that goes another way from an earlier turn is saved beside the first", async () => {
  empty(memoryDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory" }));
  const start = [user("Which fuse is for the kitchen?"), assistant("Group 3.")];
  turn([start[0]], "Group 3.");
  turn([...start, user("And the bathroom?")], "Group 5.");
  turn([...start, user("And the bathroom?"), assistant("Group 5."), user("And the attic?")], "Group 7.");
  // Back to the second turn, with another question.
  turn([...start, user("And the garage?")], "Group 6.");
  assert.equal(documents(memoryDir).length, 2);
  const texts = documents(memoryDir).map((name) => text(memoryDir, name));
  assert.ok(texts.some((saved) => saved.includes("Group 7.") && saved.includes("Group 5.")));
  assert.ok(texts.some((saved) => saved.includes("Group 6.") && !saved.includes("Group 5.")));
  // Each goes on in its own document.
  turn([...start, user("And the garage?"), assistant("Group 6."), user("Sure?")], "Yes.");
  turn([...start, user("And the bathroom?"), assistant("Group 5."), user("And the attic?"), assistant("Group 7."), user("Sure?")], "Yes, group 7.");
  assert.equal(documents(memoryDir).length, 2);
  await memory.settled();
});

test("each scope has its own source, and a conversation saved through all sources stays there", async () => {
  empty(memoryDir, sharedDir);
  const { memory, turn } = memoryFor(configWith({ all: "memory", public: "shared" }));
  turn([user("What did grandmother write about the bakery?")], "She kept a diary about it.", "all");
  turn([user("How long do I boil water?")], "One minute.", "public");
  assert.equal(documents(memoryDir).length, 1);
  assert.equal(documents(sharedDir).length, 1);
  assert.ok(text(sharedDir, documents(sharedDir)[0]).includes("One minute.") && text(memoryDir, documents(memoryDir)[0]).includes("diary"));

  // The private conversation goes on through the public scope (the user chose another model in the chat app):
  // it holds what a private source said, so it is not copied to the public source.
  const later = turn([user("What did grandmother write about the bakery?"), assistant("She kept a diary about it."), user("How long do I boil water?")], "One minute.", "public");
  assert.equal(documents(sharedDir).length, 1);
  assert.equal(documents(memoryDir).length, 1);
  assert.ok(text(memoryDir, documents(memoryDir)[0]).includes("One minute."));
  assert.ok(!documents(sharedDir).some((name) => text(sharedDir, name).includes("grandmother")));
  assert.deepEqual(later.exclude, [{ source: "memory", path: documents(memoryDir)[0] }]);

  // The other way round: a public conversation that goes on with all sources is saved with the private ones,
  // and the public document keeps what was public.
  const mixed = turn([user("How long do I boil water?"), assistant("One minute."), user("And what was grandmother's recipe?")], "Rye bread, from the diary.", "all");
  assert.equal(documents(memoryDir).length, 2);
  assert.equal(documents(sharedDir).length, 1);
  assert.ok(!text(sharedDir, documents(sharedDir)[0]).includes("Rye bread"));
  // A search in that turn leaves out the public document of the same conversation.
  assert.deepEqual(mixed.exclude, [{ source: "shared", path: documents(sharedDir)[0] }]);
  await memory.settled();
});

test("what is not saved: a scope without a source, a missing folder, an empty answer, a conversation that does not end with the user", async () => {
  empty(memoryDir, sharedDir);
  const only = memoryFor(configWith({ all: "memory" }));
  assert.equal(only.memory.open([user("How long do I boil water?")], "public"), null);
  assert.equal(memoryFor(configWith(null)).memory.open([user("How long do I boil water?")], "all"), null);
  assert.equal(only.memory.open([user("Hi"), assistant("Hello.")], "all"), null);
  assert.equal(only.memory.open("not a list", "all"), null);
  only.turn([user("How long do I boil water?")], "  ");
  assert.deepEqual(documents(memoryDir), []);

  fs.rmSync(memoryDir, { recursive: true });
  only.turn([user("How long do I boil water?")], "One minute.");
  assert.ok(!fs.existsSync(memoryDir), "a missing folder is not made: it may be a disk that is not connected");
  assert.ok(only.lines.some((line) => line.includes('the folder of the source "memory" does not exist')));
  assert.ok(!only.lines.join("\n").includes(fixture.root));
  fs.mkdirSync(memoryDir);

  // Lookups of the Chat tab are not part of what is saved.
  only.turn([user("Which burns need a doctor?"), { role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: {} } }] }, { role: "tool", content: "{\"results\":[]}", tool_name: "search_library" }, assistant("Large or deep ones."), user("And blisters?")], "Leave them closed.");
  const saved = text(memoryDir, documents(memoryDir)[0]);
  assert.ok(!saved.includes("results") && saved.includes("Large or deep ones.") && saved.includes("Leave them closed."));
  await only.memory.settled();
});

test("a saved conversation is indexed after the turn: only its source, and not into an index that has to be built first", async () => {
  empty(memoryDir, sharedDir);
  const config = configWith({ all: "memory", public: "shared" });
  await buildIndex(config, createEmbedder(config.embedding));
  const arviro = createArviro(config);
  try {
    const before = arviro.status().index;
    const { memory, turn, lines } = memoryFor(config);
    turn([user("Where do we keep the spare keys of the caravan?")], "In the blue tin on the shelf.");
    assert.equal((await arviro.search({ query: "spare keys caravan", source: "memory" })).results.length, 0);
    await memory.settled();
    const found = await arviro.search({ query: "spare keys caravan", source: "memory" });
    assert.equal(found.results.length, 1);
    assert.equal(found.results[0].kind, "conversation");
    assert.equal(found.results[0].read.path, documents(memoryDir)[0]);
    assert.match(found.resultPolicy, /earlier conversations, not documents.*an earlier answer of the assistant is not proof/);
    // The reader shows the document, and not the state beside it.
    assert.match((await arviro.read(found.results[0].read)).text, /blue tin/);
    await assert.rejects(arviro.read({ source: "memory", path: `${STATE_DIR}/${fs.readdirSync(path.join(memoryDir, STATE_DIR))[0]}` }), /relative path/);
    // The other sources and the maps are as they were.
    const now = arviro.status().index;
    assert.deepEqual(now.maps, before.maps);
    assert.deepEqual(now.documents.filter((row) => row.source !== "memory"), before.documents.filter((row) => row.source !== "memory"));
    assert.equal((await arviro.search({ query: "bandages", source: "library" })).results.length > 0, true);

    // A turn further: the document is indexed again, once.
    turn([user("Where do we keep the spare keys of the caravan?"), assistant("In the blue tin on the shelf."), user("And the awning pegs?")], "In the green crate.");
    await memory.settled();
    assert.equal(arviro.status().index.documents.find((row) => row.source === "memory").documents, 1);
    assert.equal((await arviro.search({ query: "awning pegs", source: "memory" })).results.length, 1);
    // A search of the conversation itself leaves its document out.
    assert.equal((await arviro.search({ query: "awning pegs", source: "memory" }, "all", { exclude: [{ source: "memory", path: documents(memoryDir)[0] }] })).results.length, 0);
    assert.equal((await arviro.search({ query: "awning pegs", source: "memory" }, "all", { exclude: [{ source: "shared", path: documents(memoryDir)[0] }] })).results.length, 1);

    // Two runs at once (a turn ends while the owner's index run is busy) both store the new document.
    turn([user("What is the tyre pressure of the trailer?")], "2.5 bar.");
    await Promise.all([memory.settled(), buildIndex(config, createEmbedder(config.embedding), { only: ["memory"] }), buildIndex(config, createEmbedder(config.embedding))]);
    assert.equal(arviro.status().index.documents.find((row) => row.source === "memory").documents, 2);
    assert.deepEqual(lines, []);

    // A document the owner removed leaves the index with the next turn.
    fs.rmSync(path.join(memoryDir, documents(memoryDir).find((name) => name.includes("tyre"))));
    turn([user("hello")], "Hello! What do you want to know?");
    await memory.settled();
    assert.equal((await arviro.search({ query: "tyre pressure trailer", source: "memory" })).results.length, 0);
  } finally {
    arviro.close();
  }

  // No index yet: the conversation is saved, and the log says why it is not found.
  const fresh = configWith({ all: "memory" }, { dataDir: path.join(fixture.root, "data-fresh") });
  const unbuilt = memoryFor(fresh);
  unbuilt.turn([user("Where is the first aid kit?")], "In the hall cupboard.");
  await unbuilt.memory.settled();
  assert.ok(documents(memoryDir).some((name) => name.includes("first-aid-kit")));
  assert.ok(unbuilt.lines.some((line) => line.includes("saved but not indexed") && line.includes("has not been built yet")));
  assert.ok(!fs.existsSync(fresh.indexPath), "no empty index is left where there was none");
  const other = createEmbedder({ provider: "none" });
  assert.match((await buildIndex(config, { ...other, model: "another-model" }, { only: ["memory"] })).skipped, /embedding model changed/);
});

test("through the chat endpoints: saved per scope, found in a later conversation, the conversation itself left out, and private stays private", async () => {
  empty(memoryDir, sharedDir);
  const config = configWith({ all: "memory", public: "shared" });
  await buildIndex(config, createEmbedder(config.embedding), { full: true });
  const server = await startServer({ all: "memory", public: "shared" });
  try {
    const told = "Remember that the oil of the generator was changed in March.";
    const first = await ask(server, "/v1", [user(told)]);
    // The model is told that the conversation is kept, and where a later one finds it.
    assert.equal(ollama.chats.at(-1).messages[0].content, `You are Bieb, the test assistant.\n\n${rememberNote("memory")}`);
    assert.match(rememberNote("memory"), /this conversation is saved when you have answered.*search_library in the source "memory".*does not show this conversation itself.*you cannot write anything yourself/);
    await server.memory.settled();
    assert.equal(documents(memoryDir).length, 1);
    assert.deepEqual(documents(sharedDir), []);
    assert.ok(text(memoryDir, documents(memoryDir)[0]).includes(told));

    // The next turn of the same conversation searches the memory: its own document is not among the results.
    const second = await ask(server, "/v1", [user(told), assistant(first), user("[memory] When was the oil of the generator changed?")]);
    assert.match(second, /^Found 0: nothing/);
    await server.memory.settled();
    assert.equal(documents(memoryDir).length, 1);

    // A new conversation finds it, marked as a conversation.
    const later = await ask(server, "/v1", [user("[memory] When was the oil of the generator changed?")]);
    assert.match(later, /^Found 1: conversation \d{4}-\d{2}-\d{2}-remember-that-the-oil/);
    assert.ok(later.includes("changed in March"));
    await server.memory.settled();
    assert.equal(documents(memoryDir).length, 2);

    // The public endpoint does not show the private source that remembers, and saves in its own.
    const outside = await ask(server, "/public/v1", [user("[memory] When was the oil of the generator changed?")]);
    assert.match(outside, /expected one of "library"\|"shared"\|/);
    assert.ok(!outside.includes("March"));
    const shared = await ask(server, "/public/v1", [user("[shared] When was the oil of the generator changed?")]);
    assert.ok(ollama.chats.at(-1).messages[0].content.endsWith(rememberNote("shared")));
    assert.match(shared, /^Found 0: nothing/);
    await server.memory.settled();
    assert.equal(documents(sharedDir).length, 2);
    assert.ok(documents(sharedDir).every((name) => !text(sharedDir, name).includes("March")));
    const listed = await fetch(`${server.url}/public/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const tools = JSON.stringify(await listed.json());
    assert.ok(tools.includes("shared: Earlier conversations of everyone") && !tools.includes("Earlier conversations of the owner"));

    // The Chat tab is the owner's: its conversations go where those of all sources go.
    const page = await fetch(`${server.url}/admin/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [user("hello")], model: "chatty:latest" }) });
    assert.equal(page.status, 200);
    await page.text();
    await server.memory.settled();
    assert.equal(documents(memoryDir).length, 3);
    assert.deepEqual(logged.filter((line) => line.includes("chat.remember")), []);
  } finally {
    await server.close();
  }
});

test("without chat.remember the chat saves nothing, and an evaluation never does", async () => {
  empty(memoryDir, sharedDir);
  const server = await startServer(null);
  try {
    await ask(server, "/v1", [user("hello")]);
    await server.memory.settled();
    assert.equal(ollama.chats.at(-1).messages[0].content, "You are Bieb, the test assistant.");
  } finally {
    await server.close();
  }
  // Conversations of the public scope that are kept in a private source: saved, and the model, which cannot
  // search that source, is not told its name.
  const hidden = await startServer({ public: "memory" });
  try {
    await ask(hidden, "/public/v1", [user("hello")]);
    await hidden.memory.settled();
    assert.equal(ollama.chats.at(-1).messages[0].content, "You are Bieb, the test assistant.");
    assert.equal(documents(memoryDir).length, 1);
  } finally {
    await hidden.close();
  }
  empty(memoryDir);
  const config = configWith({ all: "memory", public: "shared" });
  const arviro = createArviro(config);
  try {
    const [result] = await runEval({ getArviro: () => arviro, guard: createGuard(), version: "9.9.9", models: ["chatty:latest"], questions: [{ question: "hello", sources: [], facts: [], expect: "answer" }] });
    assert.equal(result.rows.length, 1);
  } finally {
    arviro.close();
  }
  assert.deepEqual([...documents(memoryDir), ...documents(sharedDir)], []);
});

test("the turns of a conversation, its title and its document", () => {
  assert.deepEqual(turnsOf([{ role: "system", content: "Be brief." }, user("One"), user("Two"), assistant("Answer"), assistant("Again"), null, { role: "user", content: ["parts"] }, user("Three")]), { earlier: [{ user: "One\n\nTwo", answer: "Answer" }], question: "Three" });
  assert.equal(turnsOf([assistant("Hello.")]), null);
  assert.equal(titleOf("  ## How   do I\nstart the generator?  "), "How do I start the generator?");
  assert.equal(titleOf(`${"Context. ".repeat(60)}\nWhat is the answer?`), "What is the answer?");
  assert.equal(titleOf("x".repeat(400)).length, 100);
  assert.equal(titleOf(" \n "), "Conversation");
  const document = renderConversation({ title: "T", assistantName: "Bieb", created: new Date(2026, 0, 5, 9, 7), turns: [{ user: "Q1", answer: "A1", at: null }, { user: "Q2", answer: "A2", at: new Date(2026, 0, 5, 9, 8) }] });
  assert.ok(document.startsWith("# T\n\nA conversation with Bieb, saved by Arviro; started 2026-01-05 09:07."));
  assert.ok(document.endsWith("## Question\n\nQ1\n\n## Answer\n\nA1\n\n## Question (2026-01-05 09:08)\n\nQ2\n\n## Answer (2026-01-05 09:08)\n\nA2\n"));
});

test("a very long message with little but spaces and line ends is handled in linear time", () => {
  empty(memoryDir);
  const { turn } = memoryFor(configWith({ all: "memory" }));
  const long = `${" \n\t".repeat(700_000)}# ${"word ".repeat(100_000)}${"\n ".repeat(300_000)}end?`;
  const started = Date.now();
  turn([user(long)], long);
  turn([user(long), assistant(long), user(long)], long);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.equal(documents(memoryDir).length, 1);
});
