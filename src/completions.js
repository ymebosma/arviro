// The chat for other chat apps: the turn of the Chat tab (chat.js) in the form of OpenAI's chat completions,
// so that an app such as Open WebUI lists the assistant as a model and its users get the same aids:
// the thinking budget, the extra tries, the check round and the source check.
// The app sends the conversation; Arviro adds its own system prompt and runs its own tools. A system prompt
// and tools from the app are left out, and so is everything in the conversation but the texts of the user
// and the assistant and the user's photos.
import crypto from "node:crypto";
import { imagesOf } from "./images.js";

// The model ids a chat app sees, one per scope, so that an app with both connections can tell them apart.
export const MODEL_IDS = Object.freeze({ all: "arviro", public: "arviro-public" });
const MAX_ARGS_CHARS = 300;

/** The answer to GET /v1/models: the assistant as one model, under the name the owner gave it. */
export function modelList(config, scope) {
  const name = config.chat.assistantName;
  return { object: "list", data: [{ id: MODEL_IDS[scope], object: "model", created: 0, owned_by: "arviro", name: scope === "all" ? `${name} (all sources)` : name }] };
}

/** The text of a message: a string, or the text parts of a list of parts. */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}

/**
 * The conversation of a request as the chat takes it: what the user and the assistant wrote, in order, and the photos
 * of the user's messages (src/images.js): only a picture inside the request, never one at an address.
 */
export function conversationFrom(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const kept = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = textOf(message.content);
    const images = message.role === "user" ? imagesOf(message) : [];
    if (content.trim() || images.length) kept.push({ role: message.role, content, ...(images.length ? { images } : {}) });
  }
  return kept;
}

/**
 * What a turn of the chat gives a chat app. Thinking, lookups and notes go out as reasoning while the turn runs;
 * the answer goes out once, when it is final: a first answer may still be replaced by the check round or a second try,
 * and what a chat app has shown cannot be taken back.
 * Yields { reasoning } and, last, { content }.
 */
export async function* turnParts(events) {
  let answer = "";
  for await (const event of events) {
    if (event.type === "thinking") yield { reasoning: event.text };
    else if (event.type === "tool") {
      const args = JSON.stringify(event.args ?? {});
      yield { reasoning: `\n\n[${event.name} ${args.length > MAX_ARGS_CHARS ? `${args.slice(0, MAX_ARGS_CHARS)}…` : args}]\n\n` };
    } else if (event.type === "note") yield { reasoning: `\n\n[${event.text}]\n\n` };
    else if (event.type === "message" && event.message.role === "assistant" && !event.message.tool_calls?.length) answer = event.message.content;
  }
  yield { content: answer };
}

/** A stream of chat.completion.chunk objects for the parts of a turn. */
export function chunkWriter(model) {
  const base = { id: `chatcmpl-${crypto.randomUUID()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  const chunk = (delta, finish = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
  return {
    first: () => chunk({ role: "assistant", content: "" }),
    part: (part) => chunk(part.reasoning != null ? { reasoning_content: part.reasoning } : { content: part.content }),
    last: () => chunk({}, "stop"),
  };
}

/** The whole turn as one chat.completion object, for a request without streaming. */
export async function completion(events, model) {
  let content = "";
  for await (const part of turnParts(events)) if (part.content != null) content = part.content;
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
}
