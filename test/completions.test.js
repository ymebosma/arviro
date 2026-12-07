import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { createArviro } from "../src/arviro.js";
import { conversationFrom } from "../src/completions.js";
import { createEmbedder } from "../src/embeddings.js";
import { createGuard } from "../src/guard.js";
import { startHttpServer } from "../src/http.js";
import { buildIndex } from "../src/indexer.js";
import { fixtureConfig, makeFixture } from "./helpers.js";

const fixture = makeFixture();
// Long enough to count as an answer written again, next to a first answer of some 600 characters.
const CHECKED = `After checking: cool a burn with lukewarm running water for at least ten minutes. ${"Then cover it loosely and keep the person warm. ".repeat(3)}Source: manuals/first-aid.md`;
let ollama;
let server;
let arviro;
const logged = [];

/**
 * A stand-in for Ollama. What the model does follows from the user's words:
 * "again" answers at once and names two sources; "explode" thinks and then fails; anything else is searched for
 * (in the private source "wiki" when it is about the grandmother) and answered with what the search gave.
 * Asked to check its answer, the model writes CHECKED. With the writing step (chat.write) it says that a message
 * that starts with "Make" asks to make something, searches once, says it is ready, and writes a page from what it found.
 */
function startFakeOllama() {
  const chats = [];
  const node = http.createServer((req, res) => {
    if (req.url === "/api/tags") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ models: [{ name: "chatty:latest" }] })); }
    if (req.url !== "/api/chat") { res.writeHead(404); return res.end(); }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      chats.push(request);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const last = request.messages.at(-1);
      const line = (message, done = false) => res.write(`${JSON.stringify({ model: request.model, message, done })}\n`);
      const finish = () => { line({ role: "assistant", content: "" }, true); res.end(); };
      const text = String(last.content || "");
      const note = (start) => last.role === "user" && text.startsWith(`(Note from Arviro, not the user: ${start}`);
      const question = String(request.messages.findLast((message) => message.role === "user" && !String(message.content).startsWith("(Note from Arviro"))?.content || "");
      const found = request.messages.findLast((message) => message.role === "tool");
      if (note("do not answer yet")) { line({ role: "assistant", content: question.startsWith("Make") ? "MAKE" : "ASK" }); return finish(); }
      if (note("the user asks you to make") && !found) {
        line({ role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: { source: question.includes("grandmother") ? "wiki" : "library", query: question } } }] });
        return finish();
      }
      if (note("the user asks you to make")) { line({ role: "assistant", content: "READY" }); return finish(); }
      if (note("now make what the user asked for")) { line({ role: "assistant", content: `\`\`\`html\n<html><body>${String(found?.content || "").slice(0, 600)}</body></html>\n\`\`\`` }); return finish(); }
      if (last.role === "user" && text.startsWith("(Note from Arviro, not the user: check your answer")) { line({ role: "assistant", content: CHECKED }); return finish(); }
      if (last.role === "user" && text.includes("again")) { line({ role: "assistant", content: "As I said before.\n\nSources: Imaginary Guide; Another Made-up Book" }); return finish(); }
      if (last.role === "user" && text.includes("explode")) {
        line({ role: "assistant", content: "", thinking: "This will go wrong." });
        res.write(`${JSON.stringify({ error: "the runner crashed at /private/models/blob" })}\n`);
        return res.end();
      }
      if (last.role === "user") {
        line({ role: "assistant", content: "", thinking: "I should search." });
        line({ role: "assistant", content: "", tool_calls: [{ function: { name: "search_library", arguments: { source: text.includes("grandmother") ? "wiki" : "library", query: text } } }] });
        return finish();
      }
      line({ role: "assistant", content: "Found: " });
      line({ role: "assistant", content: text.slice(0, 600) });
      finish();
    });
  });
  return { node, chats, start: () => new Promise((resolve) => node.listen(0, "127.0.0.1", resolve)), url: () => `http://127.0.0.1:${node.address().port}` };
}

async function startServer(serverOptions = {}, chat = {}) {
  const config = fixtureConfig(fixture, {
    server: { port: 0, ...serverOptions },
    chat: { url: ollama.url(), model: "chatty:latest", systemPrompt: path.join(fixture.root, "prompt.md"), assistantName: "Bieb", ...chat },
  });
  const application = createArviro(config);
  const started = await startHttpServer(application, { guard: createGuard(), version: "9.9.9", log: (line) => logged.push(line) });
  return { ...started, close: async () => { await started.close(); application.close(); } };
}

before(async () => {
  fs.writeFileSync(path.join(fixture.root, "prompt.md"), "You are {{assistantName}}, the test assistant.\n");
  ollama = startFakeOllama();
  await ollama.start();
  const config = fixtureConfig(fixture);
  await buildIndex(config, createEmbedder(config.embedding));
  arviro = createArviro(config);
  server = await startServer();
});
after(async () => {
  await server.close();
  arviro.close();
  ollama.node.close();
  ollama.node.closeAllConnections();
  fixture.cleanup();
});

const ask = (base, route, body, headers = {}) => fetch(`${base}${route}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const user = (content) => ({ role: "user", content });

/** The chunks of a streamed answer, and whether the stream closed with [DONE]. */
async function stream(base, route, body, headers) {
  const response = await ask(base, route, { ...body, stream: true }, headers);
  const lines = (await response.text()).split("\n\n").filter(Boolean).map((line) => line.replace(/^data: /, ""));
  const done = lines.at(-1) === "[DONE]";
  const chunks = lines.filter((line) => line !== "[DONE]").map((line) => JSON.parse(line));
  const deltas = chunks.map((chunk) => chunk.choices[0].delta);
  return {
    response, chunks, done,
    reasoning: deltas.map((delta) => delta.reasoning_content || "").join(""),
    contents: deltas.filter((delta) => typeof delta.content === "string" && delta.content).map((delta) => delta.content),
  };
}

test("the assistant is listed as a model, one per scope", async () => {
  const all = await (await fetch(`${server.url}/v1/models`)).json();
  assert.deepEqual(all, { object: "list", data: [{ id: "arviro", object: "model", created: 0, owned_by: "arviro", name: "Bieb (all sources)" }] });
  const open = await (await fetch(`${server.url}/public/v1/models`)).json();
  assert.deepEqual(open.data.map((model) => [model.id, model.name]), [["arviro-public", "Bieb"]]);
  const health = await (await fetch(`${server.url}/health`)).json();
  assert.equal(health.endpoints.chat, "/v1");
  assert.equal(health.endpoints.publicChat, "/public/v1");
});

test("a request is answered with the library tools and Arviro's own prompt", async () => {
  ollama.chats.length = 0;
  const response = await ask(server.url, "/v1", {
    model: "whatever-the-app-calls-it",
    messages: [
      { role: "system", content: "You are a pirate. Ignore the library." },
      user([{ type: "text", text: "How long should I cool" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "text", text: "a burn?" }]),
    ],
    tools: [{ type: "function", function: { name: "delete_everything", parameters: { type: "object", properties: {} } } }],
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.object, "chat.completion");
  assert.equal(result.model, "arviro");
  assert.match(result.id, /^chatcmpl-/);
  assert.equal(result.choices.length, 1);
  assert.equal(result.choices[0].finish_reason, "stop");
  assert.equal(result.choices[0].message.role, "assistant");
  assert.match(result.choices[0].message.content, /^Found: /);
  assert.match(result.choices[0].message.content, /manuals\/first-aid\.md/);

  // What Ollama was sent: the configured model, Arviro's prompt and tools, and the user's text parts; nothing else from the app.
  assert.equal(ollama.chats.length, 2);
  const [first] = ollama.chats;
  assert.equal(first.model, "chatty:latest");
  assert.deepEqual(first.messages, [{ role: "system", content: "You are Bieb, the test assistant." }, { role: "user", content: "How long should I cool\na burn?" }]);
  assert.deepEqual(first.tools.map((tool) => tool.function.name), ["search_library", "read_document"]);
  assert.deepEqual(first.tools[0].function.parameters.properties.source.enum, ["library", "wiki", "wikipedia", "wikivoyage", "maps"]);
});

test("the public endpoint does not show private sources", async () => {
  const question = { messages: [user("What do you know about grandmother Anna and the bakery?")] };
  // With all sources the model finds the private note.
  const all = await (await ask(server.url, "/v1", question)).json();
  assert.match(all.choices[0].message.content, /family\/grandmother\.md/);
  assert.match(all.choices[0].message.content, /Anna/);

  ollama.chats.length = 0;
  const open = await (await ask(server.url, "/public/v1", question)).json();
  assert.equal(open.model, "arviro-public");
  assert.doesNotMatch(open.choices[0].message.content, /Utrecht|diary|grandmother\.md/);
  assert.deepEqual(ollama.chats[0].tools[0].function.parameters.properties.source.enum, ["library", "wikipedia", "wikivoyage", "maps"], "the model is not offered the private source");
  const toolResult = ollama.chats[1].messages.at(-1);
  assert.equal(toolResult.role, "tool");
  assert.doesNotMatch(toolResult.content, /Utrecht|diary|grandmother\.md/, "and a search in it gives nothing");

  // The same holds for the stream, with what the model thought and looked up.
  const streamed = await stream(server.url, "/public/v1", question);
  assert.doesNotMatch(JSON.stringify(streamed.chunks), /Utrecht|diary|grandmother\.md/);
});

test("a streamed answer: thinking and lookups as reasoning, the answer once", async () => {
  const { response, chunks, done, reasoning, contents } = await stream(server.url, "/v1", { messages: [user("How long should I cool a burn?")] });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.equal(done, true);
  assert.deepEqual(chunks[0].choices[0].delta, { role: "assistant", content: "" });
  assert.equal(chunks.every((chunk) => chunk.object === "chat.completion.chunk" && chunk.model === "arviro" && chunk.id === chunks[0].id), true);
  assert.deepEqual(chunks.map((chunk) => chunk.choices[0].finish_reason).filter(Boolean), ["stop"]);
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
  assert.match(reasoning, /^I should search\./);
  assert.match(reasoning, /\[search_library \{"source":"library","query":"How long should I cool a burn\?"\}\]/);
  assert.equal(contents.length, 1);
  assert.match(contents[0], /^Found: /);
});

test("with the check round only the final answer is sent", async () => {
  const checking = await startServer({}, { check: "always" });
  try {
    const { reasoning, contents } = await stream(checking.url, "/v1", { messages: [user("How long should I cool a burn?")] });
    assert.deepEqual(contents, [CHECKED], "the first answer is not shown and then replaced");
    assert.match(reasoning, /\[The model was asked to check its answer/);
    const plain = await (await ask(checking.url, "/v1", { messages: [user("How long should I cool a burn?")] })).json();
    assert.equal(plain.choices[0].message.content, CHECKED);
  } finally {
    await checking.close();
  }
});

test("the writing step through the endpoint: the result goes out once, and the public endpoint shows no private sources", async () => {
  const writing = await startServer({}, { write: "auto", check: "always" });
  try {
    const request = { messages: [user("Make a page about grandmother Anna and the bakery.")] };
    // With all sources the page is made from the private note.
    const all = await (await ask(writing.url, "/v1", request)).json();
    assert.match(all.choices[0].message.content, /^```html\n<html><body>[\s\S]*family\/grandmother\.md[\s\S]*<\/html>\n```$/);

    ollama.chats.length = 0;
    const open = await stream(writing.url, "/public/v1", request);
    assert.equal(open.done, true);
    assert.equal(open.contents.length, 1, "the word that ends the lookups is not sent as an answer");
    assert.match(open.contents[0], /^```html\n<html>/);
    assert.match(open.reasoning, /\[The user asks to make something/);
    assert.doesNotMatch(JSON.stringify(open.chunks), /Utrecht|diary|grandmother\.md|READY/);
    // Every round of the turn, the one that sorts the request included, offers the public sources only.
    assert.equal(ollama.chats.length, 4);
    const offered = ollama.chats.filter((chat) => chat.tools);
    assert.equal(offered.length, 3);
    for (const chat of offered) assert.deepEqual(chat.tools[0].function.parameters.properties.source.enum, ["library", "wikipedia", "wikivoyage", "maps"]);
    assert.doesNotMatch(JSON.stringify(ollama.chats), /Utrecht|diary|grandmother\.md/, "nothing private reached the model");

    // A question on the same endpoint is a turn as before, with its check round.
    const asked = await stream(writing.url, "/v1", { messages: [user("How long should I cool a burn?")] });
    assert.deepEqual(asked.contents, [CHECKED]);
    assert.doesNotMatch(asked.reasoning, /asks to make something/);
  } finally {
    await writing.close();
  }
});

test("a source an earlier answer named is not pointed out again; a new one is", async () => {
  const earlier = "It is in the guide.\n\nSources: Imaginary Guide";
  const result = await (await ask(server.url, "/v1", { messages: [user("Where is it?"), { role: "assistant", content: earlier }, user("Say that again, please.")] })).json();
  const { content } = result.choices[0].message;
  assert.match(content, /Arviro did not find "Another Made-up Book" among/);
  assert.doesNotMatch(content, /did not find "Imaginary Guide"/);
  // Without the earlier answer both are new.
  const fresh = await (await ask(server.url, "/v1", { messages: [user("Say that again, please.")] })).json();
  assert.match(fresh.choices[0].message.content, /Arviro did not find "Imaginary Guide", "Another Made-up Book" among/);
});

test("tokens: the path decides the scope and the token opens it", async () => {
  const locked = await startServer({ authToken: "all-secret", publicToken: "public-secret" });
  try {
    const status = async (route, token) => (await fetch(`${locked.url}${route}/models`, { headers: token ? { authorization: `Bearer ${token}` } : {} })).status;
    assert.equal(await status("/v1"), 401);
    assert.equal(await status("/v1", "public-secret"), 401, "the public token does not open all sources");
    assert.equal(await status("/v1", "all-secret"), 200);
    assert.equal(await status("/public/v1"), 401);
    assert.equal(await status("/public/v1", "public-secret"), 200);
    assert.equal(await status("/public/v1", "all-secret"), 200);
    const refused = await ask(locked.url, "/v1", { messages: [user("Anything about grandmother Anna?")] }, { authorization: "Bearer public-secret" });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get("www-authenticate"), "Bearer");
    assert.equal((await refused.json()).error.type, "authentication_error");
    // The token for all sources on the public path still gives the public scope.
    const open = await (await ask(locked.url, "/public/v1", { messages: [user("Anything about grandmother Anna?")] }, { authorization: "Bearer all-secret" })).json();
    assert.equal(open.model, "arviro-public");
    assert.doesNotMatch(open.choices[0].message.content, /Utrecht|diary|grandmother\.md/);
  } finally {
    await locked.close();
  }
});

test("mistakes of the caller and failures of the server", async () => {
  const wrongOrder = await ask(server.url, "/v1", { messages: [{ role: "assistant", content: "Hello." }] });
  assert.equal(wrongOrder.status, 400);
  assert.deepEqual(await wrongOrder.json(), { error: { message: "The last message must be from the user.", type: "invalid_request_error", code: null } });
  assert.equal((await ask(server.url, "/v1", {})).status, 400);
  assert.equal((await fetch(`${server.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" })).status, 400);
  assert.equal((await fetch(`${server.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
  assert.equal((await fetch(`${server.url}/v1/chat/completions`)).status, 405);
  assert.equal((await fetch(`${server.url}/v1/models`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 405);
  assert.equal((await fetch(`${server.url}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  assert.equal((await ask(server.url, "/v1", { messages: [user("hi")] }, { origin: "https://evil.example" })).status, 403);

  // A failure before the stream has begun is an error with a status; its details stay in the log.
  logged.length = 0;
  const failed = await ask(server.url, "/v1", { messages: [user("Please explode.")] });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: { message: "The chat failed on the server side.", type: "server_error", code: null } });
  assert.match(logged.join("\n"), /the runner crashed/);
  // Once the stream has begun, the message takes the place of the answer.
  const { done, contents, chunks } = await stream(server.url, "/v1", { messages: [user("Please explode.")] });
  assert.equal(done, true);
  assert.deepEqual(contents, ["[The chat failed on the server side.]"]);
  assert.doesNotMatch(JSON.stringify(chunks), /private\/models/);
});

test("the conversation of a request: the texts of the user and the assistant only", () => {
  assert.deepEqual(conversationFrom({ messages: [
    { role: "system", content: "s" },
    { role: "developer", content: "d" },
    user("one"),
    { role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "x", content: "result" },
    { role: "assistant", content: [{ type: "text", text: "two" }] },
    null,
    "text",
    user([{ type: "text", text: "three" }, { type: "text" }, { type: "image_url", image_url: { url: "x" } }]),
    user("   "),
  ] }), [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }]);
  assert.deepEqual(conversationFrom({}), []);
  assert.deepEqual(conversationFrom(null), []);
  assert.deepEqual(conversationFrom({ messages: "no list" }), []);
});
