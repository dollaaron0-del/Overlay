import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { AgentDecision } from "@overlay/shared";

// Flat append-only log of agent decisions, one JSON file — same read-cache /
// serialized-write-queue / tmp-rename pattern as emmy-store.ts. No delete/edit
// yet: a decision record is a historical fact once posted.
const STORE_FILE = path.join(process.cwd(), "data", "agent-decisions.json");
const TMP_FILE = `${STORE_FILE}.tmp`;

interface StoreShape {
  decisions: AgentDecision[];
}

let cache: StoreShape | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

async function readFromDisk(): Promise<StoreShape> {
  try {
    const raw = await fs.readFile(STORE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoreShape>;
    return { decisions: parsed.decisions ?? [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { decisions: [] };
    throw err;
  }
}

/**
 * Runs a read-modify-write against the store, fully serialized against every
 * other mutator through `writeQueue` — `fn` only sees the latest committed
 * state, computed and persisted atomically before the next queued mutation
 * can start. Without this, two concurrent createDecision calls (e.g. two
 * agents posting at once) would both compute `next` from the same pre-write
 * cache snapshot, and whichever write lands second would silently discard
 * the first's decision — same lost-update race projects.registry.ts's
 * mutateProjects closes for the project list.
 */
async function mutateStore(fn: (current: StoreShape) => StoreShape): Promise<StoreShape> {
  const run = writeQueue.then(async () => {
    const current = cache ?? (await readFromDisk());
    const next = fn(current);
    await fs.mkdir(path.dirname(STORE_FILE), { recursive: true });
    await fs.writeFile(TMP_FILE, JSON.stringify(next, null, 2), "utf8");
    await fs.rename(TMP_FILE, STORE_FILE);
    cache = next;
    return next;
  });
  // Keep the queue itself always-resolving so one failed mutation (e.g. a
  // disk error) doesn't permanently wedge every subsequent mutation behind a
  // rejected promise.
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function ensureLoaded(): Promise<StoreShape> {
  if (cache === null) cache = await readFromDisk();
  return cache;
}

/** Newest first; filtered to one project when `projectId` is given. */
export async function listDecisions(projectId?: string): Promise<AgentDecision[]> {
  const store = await ensureLoaded();
  const decisions = projectId ? store.decisions.filter((d) => d.projectId === projectId) : store.decisions;
  return [...decisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createDecision(input: {
  agentId: string;
  projectId?: string;
  title: string;
  outcome: string;
  reasoning: string;
  sources: AgentDecision["sources"];
  sentiment?: AgentDecision["sentiment"];
}): Promise<AgentDecision> {
  const decision: AgentDecision = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...input,
  };
  await mutateStore((current) => ({ decisions: [...current.decisions, decision] }));
  return decision;
}
