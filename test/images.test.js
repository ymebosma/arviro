import assert from "node:assert/strict";
import test from "node:test";
import { cleanImage, imagesOf, keepNewestImages, MAX_IMAGE_BYTES, PHOTO_MARK, withPhotoMark } from "../src/images.js";
import { TINY_PNG } from "./helpers.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]).toString("base64");
const WEBP = Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1").toString("base64");

test("a photo is plain base64 of a picture Ollama reads, from base64 or a data: URL", () => {
  assert.equal(cleanImage(TINY_PNG), TINY_PNG);
  assert.equal(cleanImage(`data:image/png;base64,${TINY_PNG}`), TINY_PNG);
  assert.equal(cleanImage(`  data:image/jpeg;base64,${JPEG}\n`), JPEG);
  assert.equal(cleanImage(WEBP), WEBP);
  // Line breaks inside the base64 are no part of it.
  assert.equal(cleanImage(TINY_PNG.replace(/(.{20})/g, "$1\r\n")), TINY_PNG);
  for (const wrong of [null, 12, "", "data:text/plain;base64,aGVsbG8=", `data:image/png,${TINY_PNG}`, "not base64 at all!", Buffer.from("plain text, not a picture").toString("base64"), TINY_PNG.slice(1)]) {
    assert.throws(() => cleanImage(wrong), /could not be read\. Send a JPEG, PNG, WebP or GIF picture/, String(wrong).slice(0, 30));
  }
  assert.throws(() => cleanImage("A".repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4)), /larger than 6 MB/);
});

test("the photos of a message: `images` and OpenAI's image parts, never an address", () => {
  assert.deepEqual(imagesOf({ role: "user", content: "x" }), []);
  assert.deepEqual(imagesOf({ role: "user", content: "x", images: [TINY_PNG] }), [TINY_PNG]);
  assert.deepEqual(imagesOf({ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG}` } }, { type: "image_url", image_url: `data:image/jpeg;base64,${JPEG}` }] }), [TINY_PNG, JPEG]);
  for (const url of ["https://example.com/a.png", "file:///etc/passwd", "//example.com/a.png", undefined]) {
    assert.throws(() => imagesOf({ role: "user", content: [{ type: "image_url", image_url: { url } }] }), /must be inside the request \(a data: URL\)/);
  }
  assert.throws(() => imagesOf({ role: "user", images: Array(13).fill(TINY_PNG) }), /at most 3 photos/);
});

test("only the photos of the newest messages go along, at most three; a question with more is refused", () => {
  const messages = [
    { role: "user", content: "a", images: ["1", "2"] },
    { role: "assistant", content: "b" },
    { role: "user", content: "c", images: ["3"] },
    { role: "assistant", content: "d" },
    { role: "user", content: "e", images: ["4", "5"] },
  ];
  keepNewestImages(messages);
  assert.deepEqual(messages.map((message) => message.images ?? null), [null, null, ["3"], null, ["4", "5"]]);
  assert.ok(!("images" in messages[0]));
  assert.throws(() => keepNewestImages([{ role: "user", content: "x", images: ["1", "2", "3", "4"] }]), /at most 3 photos/);
});

test("a saved question says that a photo came with it, in front of what the user wrote", () => {
  assert.equal(withPhotoMark("How do I treat this?", 1), `${PHOTO_MARK}\n\nHow do I treat this?`);
  assert.equal(withPhotoMark("  ", 2), PHOTO_MARK);
  assert.equal(withPhotoMark("No photo.", 0), "No photo.");
});
