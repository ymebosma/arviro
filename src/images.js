// Photos with a question: a reader of the chat page sends a picture ("how do I treat this wound?"), a chat app sends
// one as a part of its message, `arviro eval` reads one from a file. The picture goes to Ollama on this computer, with
// the user's message of that turn, and nowhere else: not into a tool, not into a saved conversation, not to the web.
// Only a picture inside the request is taken (base64, or a data: URL); Arviro never fetches one from an address.
import { UserInputError } from "./text.js";

// Photos the model gets with one request: those of the newest messages. A conversation with more keeps its text.
export const MAX_IMAGES = 3;
// One photo, as bytes. The chat page sends at most 1600 pixels on the long side as JPEG, far below this; a chat app may
// send the photo as it was taken.
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
// What a saved conversation and a page keep of a message with photos, in front of its text: a question written after
// it still ends the same way, so the saved conversation is recognised again when the photo is no longer sent.
export const PHOTO_MARK = "[photo]";

// The first bytes of the kinds of picture Ollama reads.
const KINDS = [
  { type: "image/jpeg", starts: [0xff, 0xd8, 0xff] },
  { type: "image/png", starts: [0x89, 0x50, 0x4e, 0x47] },
  { type: "image/gif", starts: [0x47, 0x49, 0x46, 0x38] },
  { type: "image/webp", starts: [0x52, 0x49, 0x46, 0x46], at8: [0x57, 0x45, 0x42, 0x50] },
];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const DATA_URL = /^data:image\/[a-z0-9.+-]{1,30};base64,/i;

const tooLarge = () => new UserInputError(`A photo is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Send a smaller one.`);
const notAPicture = () => new UserInputError("A photo could not be read. Send a JPEG, PNG, WebP or GIF picture.");

/** A photo as Ollama takes it: plain base64 of a JPEG, PNG, WebP or GIF picture. Throws a UserInputError otherwise. */
export function cleanImage(given) {
  if (typeof given !== "string") throw notAPicture();
  let data = given.trim();
  const prefix = DATA_URL.exec(data.slice(0, 64));
  if (prefix) data = data.slice(prefix[0].length);
  else if (data.startsWith("data:")) throw notAPicture();
  // Line breaks, as some encoders write them, are no part of the picture.
  if (data.includes("\n") || data.includes("\r")) data = data.replaceAll("\n", "").replaceAll("\r", "");
  if (data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw tooLarge();
  if (data.length < 16 || data.length % 4 !== 0 || !BASE64.test(data)) throw notAPicture();
  const head = Buffer.from(data.slice(0, 24), "base64");
  const known = KINDS.some((kind) => kind.starts.every((byte, index) => head[index] === byte) && (!kind.at8 || kind.at8.every((byte, index) => head[8 + index] === byte)));
  if (!known) throw notAPicture();
  return data;
}

/**
 * The photos of a message as it arrives: `images` (a list of base64 strings or data: URLs, as the chat page and
 * Ollama write them) and the image parts of a list of parts (OpenAI's form: { type: "image_url", image_url: { url } }).
 * An address that is not a data: URL is refused: Arviro does not fetch pictures.
 */
export function imagesOf(message) {
  const found = [];
  if (Array.isArray(message?.images)) found.push(...message.images);
  if (Array.isArray(message?.content)) {
    for (const part of message.content) {
      if (!part || part.type !== "image_url") continue;
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof url !== "string" || !url.startsWith("data:")) throw new UserInputError("A photo must be inside the request (a data: URL); Arviro does not fetch pictures from an address.");
      found.push(url);
    }
  }
  if (found.length > MAX_IMAGES * 4) throw new UserInputError(`Send at most ${MAX_IMAGES} photos with a question.`);
  return found.map(cleanImage);
}

/**
 * Keep the photos of the newest messages, at most MAX_IMAGES in all, and take them off the older ones.
 * A question with more photos than that is refused. Changes `messages` in place.
 */
export function keepNewestImages(messages) {
  const last = messages.findLast((message) => message.role === "user");
  if (last?.images?.length > MAX_IMAGES) throw new UserInputError(`Send at most ${MAX_IMAGES} photos with a question.`);
  let left = MAX_IMAGES;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message.images?.length) continue;
    if (message.images.length > left) message.images = message.images.slice(0, left);
    left -= message.images.length;
    if (!message.images.length) delete message.images;
  }
  return messages;
}

/** The text of a message with photos as a saved conversation keeps it: the mark in front of what the user wrote. */
export function withPhotoMark(content, count) {
  if (!count) return content;
  const text = String(content ?? "").trim();
  return text ? `${PHOTO_MARK}\n\n${text}` : PHOTO_MARK;
}
