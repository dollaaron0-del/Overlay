import { request } from "undici";
import { config } from "../config.js";

/**
 * What a running turn has actually done so far, read from the Gateway's own
 * transcript (`sessions_history` over POST /tools/invoke, includeTools:true).
 *
 * Why this exists next to openclaw-session-status.ts: that one only answers
 * "does the Gateway list a turn as running", and a turn that hangs inside the
 * CLI is listed as running for minutes until the Gateway's no-output watchdog
 * kills it. "Running" therefore can't tell working from hanging — which is
 * exactly what Aaron asked to see (14.11.2026: "ich weiß oft nicht, ob du
 * wirklich dran arbeitest oder ob du hängst").
 *
 * Confirmed against the live Gateway on 2026-11-14: for a turn served by
 * Abo 1 (provider "claude-cli", api "anthropic-messages") every tool call is
 * appended to the transcript the moment it starts — a `toolcall` part with
 * `name` and `arguments`, joined by a `tool_result` part once it returns. So
 * the newest entry says what the turn is doing right now and since when.
 * Abo 2 (provider "claude-cli2", plain-text CLI output) writes NOTHING until
 * the final reply, so for those turns this returns an empty list and callers
 * must say "no steps visible", never "nothing is happening".
 */
export interface SessionStep {
  /** Tool-call id, or a synthetic one for text entries — stable across polls, used for counting. */
  id: string;
  /** Epoch ms of the transcript entry. */
  at: number;
  /** Short German description, safe to show as-is. */
  label: string;
  /** True for a tool call that has no result yet. */
  running: boolean;
  /** False for plain text / progress messages (a sign of life, but not a work step). */
  isTool: boolean;
}

/** Newest entries only: enough to see the current step, cheap enough to ask every few seconds. */
const HISTORY_LIMIT = 12;
const LABEL_MAX = 90;

function clip(text: string, max = LABEL_MAX): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function baseName(p: unknown): string | undefined {
  if (typeof p !== "string" || !p) return undefined;
  return p.split("/").filter(Boolean).pop();
}

/**
 * `arguments` arrives as an object, or — when the Gateway truncated a long
 * entry — as a JSON string that may no longer parse. Only ever read short,
 * purpose-describing fields from it.
 */
function readArg(args: unknown, key: string): string | undefined {
  if (args && typeof args === "object") {
    const value = (args as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  }
  if (typeof args === "string") {
    try {
      return readArg(JSON.parse(args), key);
    } catch {
      const match = args.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
      if (!match) return undefined;
      try {
        return JSON.parse(`"${match[1]}"`) as string;
      } catch {
        return match[1];
      }
    }
  }
  return undefined;
}

/**
 * Human-readable label for one tool call. Deliberately never shows a raw
 * shell command, file content or URL — only the purpose the call itself
 * declares (exec's `title`) or a generic description. Raw commands can carry
 * secrets, and they are noise for someone who only wants to know "is this
 * alive".
 */
export function describeToolCall(rawName: string, args: unknown): string {
  const name = rawName.replace(/^mcp__[a-z0-9-]+__/i, "");
  const lower = name.toLowerCase();
  const file = baseName(readArg(args, "file_path") ?? readArg(args, "path"));
  switch (lower) {
    case "exec":
    case "bash": {
      const title = readArg(args, "title") ?? readArg(args, "description");
      return title ? clip(`Befehl: ${title}`) : "führt einen Befehl aus";
    }
    case "process":
      return "wartet auf einen laufenden Befehl";
    case "read":
      return file ? clip(`liest ${file}`) : "liest eine Datei";
    case "grep":
    case "glob":
      return "durchsucht Dateien";
    case "edit":
    case "write":
    case "notebookedit":
      return file ? clip(`bearbeitet ${file}`) : "bearbeitet eine Datei";
    case "web_search":
    case "websearch": {
      const query = readArg(args, "query");
      return query ? clip(`sucht im Web: ${query}`) : "sucht im Web";
    }
    case "web_fetch":
    case "webfetch":
      return "liest eine Webseite";
    case "browser":
      return "steuert den Browser";
    case "memory_search":
    case "memory_get":
      return "schaut im Gedächtnis nach";
    case "message":
      return "schreibt einen Zwischenstand";
    case "sessions_spawn":
    case "agent":
    case "task":
      return "startet einen Hilfsagenten";
    case "sessions_history":
    case "sessions_list":
    case "sessions_search":
      return "liest frühere Gespräche";
    case "image_generate":
      return "erzeugt ein Bild";
    case "view_image":
      return "sieht sich ein Bild an";
    case "automations":
      return "richtet eine Automation ein";
    case "toolsearch":
      return "lädt ein Werkzeug";
    default:
      return clip(`Werkzeug: ${name}`);
  }
}

interface HistoryPart {
  type?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  tool_use_id?: string;
  toolCallId?: string;
  text?: string;
}

interface HistoryMessage {
  role?: string;
  provider?: string;
  timestamp?: number;
  content?: unknown;
  __openclaw?: { recordTimestampMs?: number; id?: string };
}

const TOOL_CALL_TYPES = new Set(["toolcall", "tool_use", "tooluse"]);
const TOOL_RESULT_TYPES = new Set(["tool_result", "toolresult"]);

/** Pure parser, exported for tests: transcript messages → steps at or after `sinceMs`, oldest first. */
export function stepsFromHistory(messages: HistoryMessage[], sinceMs: number): SessionStep[] {
  const steps: SessionStep[] = [];
  const finished = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const at = Math.max(message.timestamp ?? 0, message.__openclaw?.recordTimestampMs ?? 0);
    if (!at || at < sinceMs) continue;
    const parts = message.content as HistoryPart[];
    let sawTool = false;
    for (const part of parts) {
      const type = (part.type ?? "").toLowerCase();
      if (TOOL_RESULT_TYPES.has(type)) {
        const id = part.tool_use_id ?? part.toolCallId;
        if (id) finished.add(id);
        sawTool = true;
      } else if (TOOL_CALL_TYPES.has(type) && part.name) {
        sawTool = true;
        steps.push({
          id: part.id ?? `${at}:${part.name}`,
          at,
          label: describeToolCall(part.name, part.arguments),
          running: true,
          isTool: true,
        });
      }
    }
    if (!sawTool && parts.some((p) => (p.type ?? "").toLowerCase() === "text" && p.text?.trim())) {
      steps.push({
        id: `text:${message.__openclaw?.id ?? at}`,
        at,
        // provider "openclaw" = a progress message the agent sent mid-turn
        // (delivery mirror); anything else is the model writing prose.
        label: message.provider === "openclaw" ? "hat einen Zwischenstand geschickt" : "formuliert",
        running: false,
        isTool: false,
      });
    }
  }
  for (const step of steps) {
    if (step.isTool && finished.has(step.id)) step.running = false;
  }
  // A tool call can only still be running if nothing came after it.
  for (let i = 0; i < steps.length - 1; i++) steps[i].running = false;
  return steps;
}

/**
 * Steps of the turn that started at `sinceMs` on `sessionKey`, oldest first.
 * Empty array = the Gateway answered and shows nothing yet (or the backend
 * doesn't report steps — see the file comment). Undefined = the Gateway
 * couldn't be asked; callers must treat that as "unknown", not as "idle".
 */
export async function fetchSessionSteps(sessionKey: string, sinceMs: number): Promise<SessionStep[] | undefined> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) return undefined;
  try {
    const res = await request(new URL("/tools/invoke", config.OPENCLAW_CHAT_COMPLETIONS_URL).toString(), {
      method: "POST",
      headersTimeout: 8_000,
      bodyTimeout: 8_000,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}`,
      },
      body: JSON.stringify({
        tool: "sessions_history",
        args: { sessionKey, limit: HISTORY_LIMIT, includeTools: true },
      }),
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      await res.body.dump().catch(() => {});
      return undefined;
    }
    const body = (await res.body.json().catch(() => null)) as {
      ok?: boolean;
      result?: { details?: { messages?: HistoryMessage[] } };
    } | null;
    if (!body?.ok) return undefined;
    return stepsFromHistory(body.result?.details?.messages ?? [], sinceMs);
  } catch {
    return undefined;
  }
}
