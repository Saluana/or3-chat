/** Files the agent sends to an OR3 chat: from its answer, or waiting on disk for a scheduled message. */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_MEDIA_FILES = 16;
const SAVED = /^[0-9a-f]{64}$/u;

/** The files in one assistant message. Their bytes stay in OpenClaw until they are sent. */
export function messageMedia(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.flatMap((part) => {
    const file = part?.type === "image" ? part : part?.type === "attachment" ? part.attachment : undefined;
    if (typeof file?.artifactId !== "string") return [];
    return [{
      artifactId: file.artifactId,
      name: fileName(file.label ?? file.alt, file.mimeType),
      mimeType: file.mimeType || "application/octet-stream",
      sizeBytes: file.sizeBytes ?? 0,
    }];
  });
}

function fileName(name, mimeType = "") {
  const safe = String(name ?? "").replace(/[/\\\p{Cc}\p{Cf}]+/gu, "_").trim().slice(-200);
  return safe || (mimeType.startsWith("image/") ? "image" : "file");
}

/** Keeps what fits in one message, and says where the rest is. */
export function fitMedia(text, media = [], accepted = true) {
  let room = MAX_MEDIA_BYTES;
  const files = [];
  const left = [];
  for (const file of media) {
    if (accepted && files.length < MAX_MEDIA_FILES && file.sizeBytes <= room) {
      room -= file.sizeBytes;
      files.push(file);
    } else left.push(file.name);
  }
  const note = left.length ? `Open OpenClaw to see ${left.join(", ")}.` : "";
  return { text: [text.trim() && text, note].filter(Boolean).join("\n\n"), media: files };
}

export function createOr3Media({ request, origin, directory, fetch: get = globalThis.fetch, now = Date.now }) {
  const folder = join(directory, "files");
  return {
    save(buffer, name, mimeType) {
      if (buffer.length > MAX_MEDIA_BYTES) throw new Error("File is too large");
      const saved = createHash("sha256").update(buffer).digest("hex");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, saved), buffer, { mode: 0o600 });
      return { saved, name: fileName(name, mimeType), mimeType: mimeType || "application/octet-stream", sizeBytes: buffer.length };
    },

    /** Deletes saved files that no waiting message needs. New ones may not be queued yet. */
    sweep(needed) {
      let files = [];
      try {
        files = readdirSync(folder);
      } catch {
        return;
      }
      for (const file of files) {
        const path = join(folder, file);
        if (SAVED.test(file) && !needed.has(file) && now() - statSync(path).mtimeMs > 60_000) rmSync(path, { force: true });
      }
    },

    async load(sessionKey, { artifactId, saved, name, mimeType }) {
      const file = (buffer) => {
        if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) throw new Error("File is empty or too large");
        return { name, mimeType, dataBase64: buffer.toString("base64") };
      };
      if (saved) {
        if (!SAVED.test(saved)) throw new Error("Unknown file");
        return file(readFileSync(join(folder, saved)));
      }
      const result = await request("artifacts.download", { sessionKey, artifactId }, ["operator.read"]);
      if (result?.encoding === "base64") return file(Buffer.from(result.data, "base64"));
      // Only this gateway's own short-lived link.
      const url = new URL(String(result?.url), origin());
      if (!result?.url || url.origin !== new URL(origin()).origin) throw new Error("File is not available");
      const response = await get(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!response.ok || Number(response.headers.get("content-length")) > MAX_MEDIA_BYTES) throw new Error("File is not available");
      return file(Buffer.from(await response.arrayBuffer()));
    },
  };
}
