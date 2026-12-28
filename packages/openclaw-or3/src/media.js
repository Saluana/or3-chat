/** Files the agent sends to an OR3 chat: from its answer, or waiting on disk for a scheduled message. */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_MEDIA_FILES = 16;
const SAVED = /^[0-9a-f]{64}$/u;
const UNFINISHED = /^[0-9a-f]{64}\..+\.tmp$/u;

const digest = (buffer) => createHash("sha256").update(buffer).digest("hex");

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

  /** Keeps an identical file for another minute at least. Needs no room, so it works on a full disk. */
  function keepSaved(path, saved, size) {
    try {
      const found = lstatSync(path);
      // An older version could leave part of a file under this name.
      if (!found.isFile() || found.size !== size || digest(readFileSync(path)) !== saved) return false;
      const time = new Date(now());
      utimesSync(path, time, time);
      return true;
    } catch {
      return false;
    }
  }

  /** All or nothing: an earlier message may still be waiting to send the file at this path. */
  function replaceFile(path, buffer) {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, buffer, { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, path);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The failed write is what matters. A sweep removes what is left.
      }
      throw error;
    }
  }

  return {
    save(buffer, name, mimeType) {
      if (buffer.length > MAX_MEDIA_BYTES) throw new Error("File is too large");
      const saved = digest(buffer);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const path = join(folder, saved);
      if (!keepSaved(path, saved, buffer.length)) replaceFile(path, buffer);
      return { saved, name: fileName(name, mimeType), mimeType: mimeType || "application/octet-stream", sizeBytes: buffer.length };
    },

    /** Deletes saved files that no waiting message needs, and unfinished ones. New ones may still be in use. */
    sweep(needed) {
      let files = [];
      try {
        files = readdirSync(folder);
      } catch {
        return;
      }
      for (const file of files) {
        if (!(SAVED.test(file) && !needed.has(file)) && !UNFINISHED.test(file)) continue;
        const path = join(folder, file);
        const found = statSync(path, { throwIfNoEntry: false });
        if (found && now() - found.mtimeMs > 60_000) rmSync(path, { force: true });
      }
    },

    async load(sessionKey, { artifactId, saved, name, mimeType }) {
      const file = (buffer) => {
        if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) throw new Error("File is empty or too large");
        return { name, mimeType, dataBase64: buffer.toString("base64") };
      };
      if (saved) {
        if (!SAVED.test(saved)) throw new Error("Unknown file");
        const buffer = readFileSync(join(folder, saved));
        // Damaged bytes are never sent: the message names the file instead.
        if (digest(buffer) !== saved) throw new Error("Saved file is damaged");
        return file(buffer);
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
