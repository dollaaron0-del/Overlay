import fs from "node:fs/promises";
import path from "node:path";
import type { EmmyAttachment } from "@overlay/shared";
import { resolveSafePath } from "../files/safe-path.js";

// Known types get a clean, fixed extension + kind. Anything else is still
// accepted (kind "document") because Emmy runs on the same box and can open
// whatever lands here with its own tools — the point is to let Aaron send "all
// kinds of files", not to gatekeep. The stored filename is always
// server-generated, never the client name, so a weird type can't smuggle a
// path or an executable-looking name into the tree.
const KNOWN_TYPES: Record<string, { ext: string; kind: "image" | "document" }> = {
  "image/jpeg": { ext: "jpg", kind: "image" },
  "image/png": { ext: "png", kind: "image" },
  "image/webp": { ext: "webp", kind: "image" },
  "image/gif": { ext: "gif", kind: "image" },
  "image/heic": { ext: "heic", kind: "image" },
  "application/pdf": { ext: "pdf", kind: "document" },
  "text/plain": { ext: "txt", kind: "document" },
  "text/markdown": { ext: "md", kind: "document" },
  "text/csv": { ext: "csv", kind: "document" },
  "application/json": { ext: "json", kind: "document" },
  "application/msword": { ext: "doc", kind: "document" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { ext: "docx", kind: "document" },
  "application/vnd.ms-excel": { ext: "xls", kind: "document" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { ext: "xlsx", kind: "document" },
  "application/vnd.ms-powerpoint": { ext: "ppt", kind: "document" },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": { ext: "pptx", kind: "document" },
  "application/zip": { ext: "zip", kind: "document" },
  "application/gzip": { ext: "gz", kind: "document" },
};

// Per-file cap; the route's overall body-size limit (server.ts) covers the
// base64 overhead of several files in one request.
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface AttachmentInput {
  dataBase64: string;
  mimeType: string;
  originalName: string;
}

/** Where a chat's attachments live: data/emmy-attachments/<chatId>/. */
export function attachmentsDir(chatId: string): string {
  return path.join(process.cwd(), "data", "emmy-attachments", chatId);
}

/** Derives a safe extension from the client name for unknown types: alnum only, max 8 chars, "bin" fallback. */
function safeExtFromName(originalName: string): string {
  const raw = path.extname(originalName).replace(/^\./, "").toLowerCase();
  const cleaned = raw.replace(/[^a-z0-9]/g, "").slice(0, 8);
  return cleaned || "bin";
}

/** Saves a server-generated file (e.g. a rendered PDF report) straight from a Buffer — no base64 round-trip needed. */
export async function saveGeneratedAttachment(
  chatId: string,
  buffer: Buffer,
  originalName: string,
  mimeType: string,
): Promise<EmmyAttachment> {
  const dir = attachmentsDir(chatId);
  await fs.mkdir(dir, { recursive: true });
  const known = KNOWN_TYPES[mimeType];
  const ext = known?.ext ?? safeExtFromName(originalName);
  const kind: "image" | "document" = known?.kind ?? (mimeType.startsWith("image/") ? "image" : "document");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${stamp}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await fs.writeFile(path.join(dir, filename), buffer);
  return { filename, originalName, mimeType, kind };
}

/**
 * Minimal extension→mime map for a locally-dropped file (attachLocalPath /
 * the ATTACH: marker below) — just enough for the file types Emmy actually
 * produces herself (design drafts, generated images). Not meant to be
 * exhaustive; attachLocalUploadFile falls back to a generic octet-stream for
 * anything unrecognized.
 */
const LOCAL_ATTACH_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  // Documents too, so a background worker's report can ship them with a
  // proper type instead of octet-stream (2026-10-06).
  ...Object.fromEntries(Object.entries(KNOWN_TYPES).map(([mime, { ext }]) => [`.${ext}`, mime])),
};

/**
 * The one folder a locally-dropped file is ever allowed to come from. This
 * claim was never actually enforced in code once (see git history of
 * emmy-inbound.routes.ts): attachLocalPath used to be fed straight into
 * fs.readFile, so a value like "/opt/overlay/.env" or "/etc/passwd" would be
 * read (and attached to the chat, visible to Aaron) whenever the overlay
 * process happens to have read access to it — e.g. via prompt injection from
 * a malicious research source tricking the agent into naming a path outside
 * the intended folder. Only the basename is taken and resolved against this
 * fixed root so a traversal segment can't escape it either.
 */
const EMMY_UPLOADS_DIR = path.join(process.cwd(), "data", "emmy-uploads");

/** Resolves a requested local path to a real file strictly inside EMMY_UPLOADS_DIR. */
export function resolveEmmyUploadPath(localPath: string): Promise<string> {
  return resolveSafePath(EMMY_UPLOADS_DIR, path.basename(localPath));
}

/**
 * Reads a file Emmy already dropped into EMMY_UPLOADS_DIR herself (a
 * generated image, a draft, ...) and saves it as a real chat attachment.
 * Swallows a bad/missing/outside-the-uploads-folder path — the caller's text
 * reply must still land even if the attachment doesn't exist.
 */
export async function attachLocalUploadFile(chatId: string, localPath: string): Promise<EmmyAttachment | undefined> {
  try {
    const resolved = await resolveEmmyUploadPath(localPath);
    const buffer = await fs.readFile(resolved);
    const mime = LOCAL_ATTACH_MIME[path.extname(resolved).toLowerCase()] ?? "application/octet-stream";
    return await saveGeneratedAttachment(chatId, buffer, path.basename(resolved), mime);
  } catch {
    return undefined;
  }
}

/** Matches a `ATTACH: <path>` line Emmy ends her reply with to flag a file she dropped in EMMY_UPLOADS_DIR for real attachment. */
const ATTACH_MARKER_RE = /^ATTACH:[ \t]*(.+)$/gm;

/**
 * Pulls every `ATTACH: <path>` line out of a raw agent reply (the native
 * OpenClaw image/video/music tools write their output under
 * ~/.openclaw/media/, which the overlay system user structurally cannot read
 * — see TOOLS.md/MEMORY.md — so Emmy is instructed to copy anything she wants
 * shown as a real attachment into EMMY_UPLOADS_DIR first and flag it with
 * this marker; see the "So antwortest du" instructions in
 * emmy-turn-message.ts). Resolves/saves each one and strips the marker lines
 * out of the visible text — Aaron should never see a raw server path.
 */
export async function splitAttachMarkers(chatId: string, text: string): Promise<{ text: string; attachments: EmmyAttachment[] }> {
  const matches = [...text.matchAll(ATTACH_MARKER_RE)];
  if (matches.length === 0) return { text, attachments: [] };

  const attachments: EmmyAttachment[] = [];
  for (const match of matches) {
    const saved = await attachLocalUploadFile(chatId, match[1].trim());
    if (saved) attachments.push(saved);
  }
  const cleaned = text.replace(ATTACH_MARKER_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, attachments };
}

export async function saveEmmyAttachments(chatId: string, inputs: AttachmentInput[]): Promise<EmmyAttachment[]> {
  if (inputs.length === 0) return [];
  const dir = attachmentsDir(chatId);
  await fs.mkdir(dir, { recursive: true });

  const saved: EmmyAttachment[] = [];
  for (const input of inputs) {
    const known = KNOWN_TYPES[input.mimeType];
    const ext = known?.ext ?? safeExtFromName(input.originalName);
    const kind: "image" | "document" = known?.kind ?? (input.mimeType.startsWith("image/") ? "image" : "document");

    const buffer = Buffer.from(input.dataBase64, "base64");
    if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Datei zu groß: ${input.originalName}`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `${stamp}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    await fs.writeFile(path.join(dir, filename), buffer);
    saved.push({ filename, originalName: input.originalName, mimeType: input.mimeType, kind });
  }
  return saved;
}
