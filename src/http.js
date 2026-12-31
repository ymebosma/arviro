// MCP over Streamable HTTP, for clients such as Open WebUI, and the chat as a model for chat apps (completions.js).
// The server is stateless: every POST is handled on its own, and replies are plain JSON (the chat can stream).
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ConfigError, createAdmin } from "./admin.js";
import { createChat } from "./chat.js";
import { chatPageFile, chatPageInfo } from "./chatpage.js";
import { chunkWriter, completion, conversationFrom, MODEL_IDS, modelList, turnParts } from "./completions.js";
import { createMemory } from "./conversations.js";
import { createMcpServer, SERVER_NAME } from "./mcp.js";
import { ServiceError, UserInputError } from "./text.js";

const MAX_BODY_BYTES = 1024 * 1024;
// A chat app sends the whole conversation with every request, with its photos (src/images.js).
const MAX_CHAT_BODY_BYTES = 32 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload), "cache-control": "no-store", ...headers });
  res.end(payload);
}

function rpcError(res, status, message, headers = {}, code = -32000) {
  send(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function tokenMatches(header, token) {
  const given = Buffer.from(String(header || "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * Endpoints: POST /mcp (all sources), POST /public/mcp (public sources only), GET /health,
 * the chat as a model under /v1 (all sources) and /public/v1 (public sources only): GET models and
 * POST chat/completions, the chat page under /chat/ (all sources) and /public/chat/ (public sources only; see
 * chatpage.js), and the admin page under /admin/ (see admin.js) for connections from this computer.
 * `server.authToken` protects /mcp, /v1, the API of /chat/ and the admin API; `server.publicToken` protects /public/mcp,
 * /public/v1 and the API of /public/chat/;
 * the token for all sources is also accepted on the public endpoints.
 * @param {object} [options.admin]  `fetchImpl` and `platform` for the admin page's checks (tests)
 * @returns {Promise<{ url: string, port: number, replace(next): void, close(): Promise<void> }>}
 */
export function startHttpServer(arviro, { guard, version, log = () => {}, admin: adminOptions = {}, networkInterfaces = os.networkInterfaces }) {
  let current = arviro;
  const { server: settings } = arviro.config;
  const loopbackOnly = LOOPBACK.has(settings.host);
  const allowedHosts = new Set(settings.allowedHosts.map((host) => host.toLowerCase()));
  let listeningPort = settings.port;

  /**
   * Whether a Host is a bare address of one of this computer's own network connections, with the server's port. A
   * page of another site that reaches this server by a name it controls (DNS rebinding) sends that name; a page on
   * another computer sends that computer's address. Looked up for each request: the addresses change with the network.
   */
  function ownAddress(host) {
    if (loopbackOnly || !settings.ownAddresses) return false;
    const bracketed = host.startsWith("[");
    const end = bracketed ? host.indexOf("]") : host.lastIndexOf(":");
    if (end < 0) return false;
    const address = bracketed ? host.slice(1, end) : host.slice(0, end);
    const port = host.slice(bracketed ? end + 2 : end + 1);
    if ((bracketed && host[end + 1] !== ":") || port !== String(listeningPort) || net.isIP(address) === 0) return false;
    return Object.values(networkInterfaces()).flat().some((item) => item && item.address.toLowerCase() === address);
  }
  const acceptedHost = (host) => allowedHosts.has(host) || ownAddress(host);
  const replace = (next) => {
    const previous = current;
    current = next;
    if (previous !== next) previous.close();
  };
  // The conversations of the Chat tab and of the chat endpoints are saved when chat.remember says where.
  const memory = createMemory({ getArviro: () => current, log, ...(adminOptions.fetchImpl ? { fetchImpl: adminOptions.fetchImpl } : {}) });
  const admin = settings.admin ? createAdmin({ getArviro: () => current, replace, guard, version, log, memory, ...adminOptions }) : null;
  const chat = createChat({ getArviro: () => current, guard, version, log, memory, ...(adminOptions.fetchImpl ? { fetchImpl: adminOptions.fetchImpl } : {}) });
  // One HTTP connection is one guard session. Clients keep a connection open during a chat turn,
  // so a model that loops is slowed down without affecting other users.
  const connections = new WeakMap();
  let connectionCount = 0;
  const connectionId = (socket) => {
    if (!connections.has(socket)) connections.set(socket, connectionCount += 1);
    return connections.get(socket);
  };

  function authorized(req, scope) {
    const header = req.headers.authorization;
    if (scope === "all") return !settings.authToken || tokenMatches(header, settings.authToken);
    if (!settings.publicToken) return true;
    return tokenMatches(header, settings.publicToken) || Boolean(settings.authToken && tokenMatches(header, settings.authToken));
  }

  /** The admin page is for the owner: from this computer, or with the token of /mcp when one is set. */
  function adminAllowed(req) {
    if (!admin) return false;
    return LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) || Boolean(settings.authToken);
  }

  async function handleAdmin(req, res, url) {
    if (!adminAllowed(req)) return rpcError(res, 404, "Not found.");
    const rest = url.pathname.slice("/admin/".length);
    if (!rest.startsWith("api/")) {
      if (req.method !== "GET") return rpcError(res, 405, "Method not allowed.", { allow: "GET" });
      const file = admin.staticFile(rest);
      if (!file) return rpcError(res, 404, "Not found.");
      res.writeHead(200, { "content-type": file.type, "content-length": file.body.length, "cache-control": "no-store", "content-security-policy": "default-src 'self'; img-src 'self' data:", "x-content-type-options": "nosniff" });
      return res.end(file.body);
    }
    if (settings.authToken && !tokenMatches(req.headers.authorization, settings.authToken)) return send(res, 401, { error: "This server has a token (server.authToken); enter it to use the admin page." }, { "www-authenticate": "Bearer" });
    const route = rest.slice("api/".length);
    let body = null;
    if (req.method === "POST") {
      // A browser can only send JSON cross-site after a CORS preflight, which this server never answers.
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "Send JSON." });
      try { body = await readJson(req, route === "chat" ? MAX_CHAT_BODY_BYTES : MAX_BODY_BYTES); } catch (error) { return send(res, 400, { error: `Invalid request body: ${error.message}` }); }
    } else if (req.method !== "GET") {
      return send(res, 405, { error: "Method not allowed." }, { allow: "GET, POST" });
    }
    try {
      if (req.method === "POST" && route === "chat") return await streamAdmin(req, res, route, body);
      const result = await admin.api(req.method, route, url.searchParams, body);
      return send(res, result.status, result.body);
    } catch (error) {
      if (error instanceof UserInputError || error instanceof ConfigError) return send(res, 400, { error: error.message });
      throw error;
    }
  }

  /** Events of a streaming admin call, one JSON object per line. A closed connection stops the work. */
  async function streamAdmin(req, res, route, body) {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const events = admin.stream(route, body, controller.signal);
    let started = false;
    try {
      for await (const event of events) {
        if (!started) { res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" }); started = true; }
        res.write(`${JSON.stringify(event)}\n`);
      }
      if (!started) res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
      res.end(`${JSON.stringify({ type: "done" })}\n`);
    } catch (error) {
      if (controller.signal.aborted) return res.end();
      const safe = error instanceof UserInputError || error instanceof ConfigError;
      if (!safe) log(`chat failed: ${error.stack || error.message}`);
      const message = safe ? error.message : `The chat failed: ${error.message}`;
      if (!started) return send(res, safe ? 400 : 502, { error: message });
      res.end(`${JSON.stringify({ type: "error", message })}\n`);
    }
  }

  /**
   * The chat page: its files, GET api/info and POST api/chat (the events of a turn, one JSON object per line).
   * The path decides the scope, as for MCP, and the scope's token is asked for the API when one is set.
   * The page sends what the user and the assistant wrote; the model is the server's own.
   */
  /** The ids of the sources a reader chose on the chat page, or null for all: a bounded list of short strings. */
  const chosenSources = (body) => (Array.isArray(body?.sources) ? body.sources.slice(0, 500).filter((id) => typeof id === "string" && id.length <= 200) : null);

  async function handleChatPage(req, res, scope, rest) {
    if (!rest.startsWith("api/")) {
      if (req.method !== "GET") return rpcError(res, 405, "Method not allowed.", { allow: "GET" });
      const file = chatPageFile(rest);
      if (!file) return rpcError(res, 404, "Not found.");
      res.writeHead(200, { "content-type": file.type, "content-length": file.body.length, "cache-control": "no-store", "content-security-policy": "default-src 'self'; img-src 'self' data:", "x-content-type-options": "nosniff" });
      return res.end(file.body);
    }
    if (!authorized(req, scope)) return send(res, 401, { error: "This server has a token; enter it to use the chat." }, { "www-authenticate": "Bearer" });
    const route = rest.slice("api/".length);
    if (route === "info") {
      if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." }, { allow: "GET" });
      // A question is sent with the page's Origin, which is only accepted at an address the owner listed.
      const host = String(req.headers.host || "").toLowerCase();
      return send(res, 200, await chatPageInfo(current, scope, () => chat.models(), acceptedHost(host) ? null : host));
    }
    if (route !== "chat") return send(res, 404, { error: "Not found." });
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." }, { allow: "POST" });
    // A browser can only send JSON cross-site after a CORS preflight, which this server never answers.
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "Send JSON." });
    let body;
    try { body = await readJson(req, MAX_CHAT_BODY_BYTES); } catch (error) { return send(res, 400, { error: `Invalid request body: ${error.message}` }); }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    let started = false;
    try {
      const chosen = current.config.chat.model || (await chat.models().catch(() => []))[0];
      // `web`: the reader switched the web on for this conversation; it counts when the owner has switched it on too.
      // `sources`: the sources the reader chose for this conversation, by their ids; those outside the scope do not count.
      // `translate`: the reader chose to have the question translated into this language (src/ui/languages.js).
      const events = chat.run({ messages: conversationFrom(body), model: chosen, signal: controller.signal, sessionKey: `page:${scope}:${Date.now()}:${Math.random()}`, scope, answersOnly: true, web: body?.web === true, sources: chosenSources(body), translate: typeof body?.translate === "string" ? body.translate : null });
      for await (const event of events) {
        if (!started) { res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" }); started = true; }
        res.write(`${JSON.stringify(event)}\n`);
      }
      if (!started) res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
      res.end(`${JSON.stringify({ type: "done" })}\n`);
    } catch (error) {
      if (controller.signal.aborted) return res.end();
      const safe = error instanceof UserInputError || error instanceof ServiceError;
      if (!safe) log(`chat page failed: ${error.stack || error.message}`);
      const message = safe ? error.message : "The chat failed on the server side.";
      if (!started) return send(res, error instanceof UserInputError ? 400 : 502, { error: message });
      res.end(`${JSON.stringify({ type: "error", message })}\n`);
    }
  }

  /**
   * The chat for other chat apps: GET models and POST chat/completions, in the form of OpenAI's API.
   * The path decides the scope, as for MCP; the model named in the request does not matter.
   */
  async function handleCompletions(req, res, scope, route) {
    const fail = (status, message, type = "invalid_request_error", headers = {}) => send(res, status, { error: { message, type, code: null } }, headers);
    if (!authorized(req, scope)) return fail(401, "Missing or wrong bearer token.", "authentication_error", { "www-authenticate": "Bearer" });
    if (route === "models") {
      if (req.method !== "GET") return fail(405, "Method not allowed.", "invalid_request_error", { allow: "GET" });
      return send(res, 200, modelList(current.config, scope));
    }
    if (route !== "chat/completions") return fail(404, "Not found. Chat endpoints: models and chat/completions.");
    if (req.method !== "POST") return fail(405, "Method not allowed.", "invalid_request_error", { allow: "POST" });
    // A browser can only send JSON cross-site after a CORS preflight, which this server never answers.
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return fail(415, "Send JSON.");
    let body;
    try { body = await readJson(req, MAX_CHAT_BODY_BYTES); } catch (error) { return fail(400, `Invalid request body: ${error.message}`); }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const model = MODEL_IDS[scope];
    const writer = chunkWriter(model);
    const write = (object) => res.write(`data: ${JSON.stringify(object)}\n\n`);
    try {
      // Without chat.model: the first chat model Ollama has.
      const chosen = current.config.chat.model || (await chat.models().catch(() => []))[0];
      // Each request is its own guard session, as each turn of the Chat tab is.
      const events = chat.run({ messages: conversationFrom(body), model: chosen, signal: controller.signal, sessionKey: `completions:${scope}:${Date.now()}:${Math.random()}`, scope, answersOnly: true });
      if (!body?.stream) return send(res, 200, await completion(events, model));
      for await (const part of turnParts(events)) {
        if (!res.headersSent) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
          write(writer.first());
        }
        write(writer.part(part));
      }
      write(writer.last());
      res.end("data: [DONE]\n\n");
    } catch (error) {
      if (controller.signal.aborted) return res.end();
      const safe = error instanceof UserInputError || error instanceof ServiceError;
      if (!safe) log(`chat endpoint failed: ${error.stack || error.message}`);
      const message = safe ? error.message : "The chat failed on the server side.";
      if (!res.headersSent) return fail(error instanceof UserInputError ? 400 : 502, message, error instanceof UserInputError ? "invalid_request_error" : "server_error");
      // The stream has begun: the message is the answer.
      write(writer.part({ content: `[${message}]` }));
      write(writer.last());
      res.end("data: [DONE]\n\n");
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      // A web page in a browser must not be able to reach a local server (DNS rebinding, cross-site requests).
      // The server's own pages are the exception: their Origin is the Host they were loaded from.
      const host = String(req.headers.host || "").toLowerCase();
      if ((loopbackOnly || settings.allowedHosts.length) && !acceptedHost(host)) return rpcError(res, 403, "Host not allowed.");
      const origin = req.headers.origin;
      const ownOrigin = Boolean(origin) && origin.toLowerCase() === `http://${host}`;
      // The files of the chat page hold nothing of the library, and a browser asks for a page's scripts with its
      // Origin. They are served at an address the owner has not listed yet, so that the page can say what is missing.
      const pageFile = settings.chatPage && req.method === "GET" && /^\/(?:public\/)?chat\/(?!api\/)/.test(url.pathname);
      if (origin && !settings.allowedOrigins.includes(origin) && !(ownOrigin && (acceptedHost(host) || pageFile))) return rpcError(res, 403, "Origin not allowed.");

      if (req.method === "GET" && url.pathname === "/health") {
        return send(res, 200, { ok: true, name: SERVER_NAME, version, endpoints: { all: "/mcp", public: "/public/mcp", chat: "/v1", publicChat: "/public/v1", ...(settings.chatPage ? { chatPage: "/chat/", publicChatPage: "/public/chat/" } : {}), ...(adminAllowed(req) ? { admin: "/admin/" } : {}) } });
      }
      if (url.pathname === "/admin/" || url.pathname.startsWith("/admin/")) return handleAdmin(req, res, url);
      if (settings.chatPage) {
        for (const [prefix, scope] of [["/chat", "all"], ["/public/chat", "public"]]) {
          if (url.pathname === prefix) { res.writeHead(302, { location: `${prefix}/` }); return res.end(); }
          if (url.pathname.startsWith(`${prefix}/`)) return await handleChatPage(req, res, scope, url.pathname.slice(prefix.length + 1));
        }
      }
      if (url.pathname === "/" || url.pathname === "/admin") {
        // The address alone leads the owner, on the computer itself, to the admin page and everyone else to the chat.
        const local = LOOPBACK_ADDRESSES.has(req.socket.remoteAddress);
        const page = adminAllowed(req) && (local || !settings.chatPage || url.pathname === "/admin") ? "/admin/" : settings.chatPage && url.pathname === "/" ? "/chat/" : null;
        if (!page) return rpcError(res, 404, "Not found. MCP endpoints: /mcp and /public/mcp.");
        res.writeHead(302, { location: page });
        return res.end();
      }
      if (url.pathname.startsWith("/v1/")) return await handleCompletions(req, res, "all", url.pathname.slice("/v1/".length));
      if (url.pathname.startsWith("/public/v1/")) return await handleCompletions(req, res, "public", url.pathname.slice("/public/v1/".length));
      const scope = url.pathname === "/mcp" ? "all" : url.pathname === "/public/mcp" ? "public" : null;
      if (!scope) return rpcError(res, 404, "Not found. MCP endpoints: /mcp and /public/mcp.");
      if (!authorized(req, scope)) return rpcError(res, 401, "Missing or wrong bearer token.", { "www-authenticate": "Bearer" });
      if (req.method !== "POST") return rpcError(res, 405, "Method not allowed: this server only accepts POST.", { allow: "POST" });
      if (!current.sources(scope).length) return rpcError(res, 503, "No sources are configured yet. The owner can add some on the admin page.");

      let body;
      try { body = await readJson(req); } catch (error) { return rpcError(res, 400, `Invalid request body: ${error.message}`, {}, -32700); }
      const mcp = createMcpServer(current, { scope, guard, version, log, sessionKey: `${scope}:${connectionId(req.socket)}` });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      log(`request failed: ${error.stack || error.message}`);
      if (!res.headersSent) rpcError(res, 500, "Internal server error.", {}, -32603);
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, () => {
      const { port } = server.address();
      listeningPort = port;
      for (const name of ["127.0.0.1", "localhost", "[::1]"]) allowedHosts.add(`${name}:${port}`);
      if (!loopbackOnly && !settings.authToken) log(`warning: listening on ${settings.host} without server.authToken; anyone who can reach this port can search every source`);
      // A page asks from the address it was opened at, and that address is only accepted when the owner listed it.
      if (!loopbackOnly && settings.chatPage && settings.ownAddresses) log(`note: other devices can open the chat page at this computer's address on any network it is on (for example http://192.168.1.20:${port}/chat/); a name such as my-computer.local:${port} is accepted once it is in server.allowedHosts`);
      else if (!loopbackOnly && settings.chatPage && !settings.allowedHosts.length) log(`note: other devices can open the chat page, but it can only ask once their address for this computer is in server.allowedHosts (for example "192.168.1.20:${port}" or "my-computer.local:${port}")`);
      const shownHost = settings.host.includes(":") ? `[${settings.host}]` : settings.host;
      resolve({
        url: `http://${shownHost}:${port}`,
        port,
        replace,
        current: () => current,
        memory,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
