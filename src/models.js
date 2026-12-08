// Whether Ollama's library holds another version of the models that are installed here. It only asks:
// nothing is pulled, because a newer chat model can answer differently and the embeddings of a newer
// embedding model do not go together with the ones in the index. The owner decides.
import crypto from "node:crypto";
import { hasModel } from "./setup.js";

const USER_AGENT = "arviro-library (https://github.com/ymebosma/arviro)";
// A tag in the registry is one manifest, or a list of manifests: one per runner (GGUF, MLX).
const ACCEPT = [
  "application/vnd.ollama.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
].join(", ");
const TIMEOUT_MS = 20_000;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REGISTRY_HOST = "registry.ollama.ai";

const hexOf = (digest) => String(digest || "").replace(/^sha256:/, "").toLowerCase();

/**
 * The path of a model in Ollama's registry: `name` and `name:tag` are in `library`, `user/name` is that user's.
 * Null for a model from another server (`hf.co/user/name`) and for a name the registry cannot have.
 */
export function registryPath(name) {
  const text = String(name);
  const slash = text.lastIndexOf("/");
  const colon = text.lastIndexOf(":");
  const tag = colon > slash ? text.slice(colon + 1) : "latest";
  const parts = (colon > slash ? text.slice(0, colon) : text).split("/");
  if (parts.length === 3 && parts[0] === REGISTRY_HOST) parts.shift();
  if (parts.length === 1) parts.unshift("library");
  if (parts.length !== 2 || ![...parts, tag].every((part) => PART.test(part))) return null;
  return `${parts[0]}/${parts[1]}/manifests/${tag}`;
}

async function bodyOf(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_MANIFEST_BYTES) return null;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** The digests the registry has for a tag: `{ digests }`, or `{ missing: true }` when it does not know the model. */
async function remoteDigests(registry, target, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${registry}/v2/${target}`, { headers: { "user-agent": USER_AGENT, accept: ACCEPT }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw Object.assign(new Error(error.name === "TimeoutError" ? "the registry did not answer in time" : "the registry is not reachable"), { unreachable: true });
  }
  if (response.status === 404) return { missing: true };
  if (!response.ok) throw new Error(`the registry answered ${response.status}`);
  const body = await bodyOf(response);
  if (!body) throw new Error("the registry's answer is too large");
  let manifest;
  try { manifest = JSON.parse(body.toString("utf8")); } catch { throw new Error("the registry's answer is not JSON"); }
  // A list names the manifest of each runner; Ollama installed one of them.
  if (Array.isArray(manifest?.manifests)) return { digests: manifest.manifests.map((entry) => hexOf(entry?.digest)).filter(Boolean) };
  // A single manifest is known by the hash of its bytes, which is the digest Ollama reports.
  if (Array.isArray(manifest?.layers)) return { digests: [crypto.createHash("sha256").update(body).digest("hex")] };
  throw new Error("the registry's answer is not a manifest");
}

/**
 * One row per model in the Ollama of the embeddings and of the chat:
 * `{ url, name, uses, verdict }` with verdict `current`, `newer`, `local` (not in the registry: made here with
 * `ollama create`), `elsewhere` (from another server), `unknown` (Ollama gives no digest) or `error`;
 * and `{ url, verdict: "unreachable" }` for an Ollama that does not answer. Models that run in Ollama's cloud are
 * left out. Never throws.
 */
export async function checkModels(config, { fetchImpl = fetch } = {}) {
  const registry = config.library.ollamaRegistry;
  if (!registry) return [];
  const embeddingUrl = config.embedding.provider === "ollama" ? config.embedding.url : null;
  const chatUrl = config.chat.url || embeddingUrl;
  const rows = [];
  // A registry that cannot be reached is asked once, not once per model.
  let down = null;
  for (const url of new Set([embeddingUrl, chatUrl].filter(Boolean))) {
    let installed;
    try {
      const response = await fetchImpl(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`Ollama answered ${response.status}`);
      installed = (await response.json()).models;
      if (!Array.isArray(installed)) installed = [];
    } catch {
      rows.push({ url, verdict: "unreachable" });
      continue;
    }
    for (const model of installed) {
      if (!model || typeof model.name !== "string" || model.remote_host || model.remote_model) continue;
      const { name } = model;
      const uses = [];
      if (url === embeddingUrl && hasModel([name], config.embedding.model)) uses.push("embedding");
      if (url === chatUrl && config.chat.model && hasModel([name], config.chat.model)) uses.push("chat");
      const row = { url, name, uses };
      const local = hexOf(model.digest);
      const target = registryPath(name);
      if (!target) rows.push({ ...row, verdict: "elsewhere" });
      else if (!local) rows.push({ ...row, verdict: "unknown" });
      else if (down) rows.push({ ...row, verdict: "error", error: down });
      else {
        try {
          const remote = await remoteDigests(registry, target, fetchImpl);
          rows.push({ ...row, verdict: remote.missing ? "local" : remote.digests.includes(local) ? "current" : "newer" });
        } catch (error) {
          if (error.unreachable) down = error.message;
          rows.push({ ...row, verdict: "error", error: error.name === "TimeoutError" ? "the registry did not answer in time" : error.message });
        }
      }
    }
  }
  return rows;
}

/** What a row says, in one line without the name. */
export function describeModel(row) {
  if (row.verdict === "unreachable") return `Ollama is not reachable at ${row.url}; its models are not checked`;
  const role = row.uses?.length ? `${row.uses.join(" and ")} model; ` : "";
  if (row.verdict === "current") return `${role}up to date`;
  if (row.verdict === "newer") {
    const then = row.uses.includes("embedding")
      ? "; then run: arviro index --full (the embeddings of the old and the new version do not go together)"
      : row.uses.includes("chat") ? "; `arviro eval` shows whether its answers changed" : "";
    return `${role}NEWER at Ollama; get it with: ollama pull ${row.name}${then}`;
  }
  if (row.verdict === "local") return `${role}not in Ollama's library; a model made here with \`ollama create\` changes only when it is made again from its base model`;
  if (row.verdict === "elsewhere") return `${role}from another server; not checked`;
  if (row.verdict === "unknown") return `${role}cannot tell: Ollama gives no version of it`;
  return `${role}ERROR: ${row.error}`;
}

/** The rows as lines under a heading, for `arviro library check` and `update`. Empty when there is nothing to say. */
export function formatModels(rows) {
  if (!rows.length) return "";
  const several = new Set(rows.map((row) => row.url)).size > 1;
  const width = Math.max(0, ...rows.map((row) => (row.name || "").length)) + 2;
  const lines = rows.map((row) => (row.name ? `${row.name.padEnd(width)}${describeModel(row)}${several ? `  (${row.url})` : ""}` : describeModel(row)));
  return ["Models in Ollama:", ...lines].join("\n");
}
