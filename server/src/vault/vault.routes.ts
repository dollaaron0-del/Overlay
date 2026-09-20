import { Router } from "express";
import { spawn } from "node:child_process";
import { z } from "zod";
import { appendAuditEntry } from "../audit/audit-log.js";
import { getRemoteUser } from "../auth/auth.middleware.js";

export const vaultRouter = Router();

// The vault itself (GPG store + keyring) lives under /home/aaron/.emmy-vault,
// owned and readable only by the `aaron` Linux user — deliberately outside
// this (unprivileged `overlay`-user) process's reach, and outside the
// workspace/git/RAG-index/chat-store tree entirely. This endpoint is a
// write-only mail slot: it can hand a value to vault-put.sh via a narrowly
// scoped sudoers rule (see docs/DEPLOYMENT.md, `overlay-emmy-vault`), which
// only ever *inserts* (GPG-encrypts with the public key) and never decrypts.
// Reading a value back out requires Aaron's own GPG passphrase in a real
// terminal — this process cannot do it even if compromised.
const VAULT_PUT_SCRIPT = "/home/aaron/.openclaw/workspace/scripts/vault/vault-put.sh";
const VAULT_USER = "aaron";
const WRITE_TIMEOUT_MS = 15_000;

const entrySchema = z.object({
  site: z.string().min(1).max(120),
  username: z.string().max(200).optional(),
  password: z.string().min(1).max(4000),
  note: z.string().max(2000).optional(),
  overwrite: z.boolean().optional(),
});

/**
 * Turns a free-typed "site" label into a safe pass(1) entry path: lowercase,
 * ascii-ish, slash allowed as a category separator, no `.`/`..` segments and
 * no leading/trailing separators — this becomes a real relative filesystem
 * path under the GPG store, so it must not be able to escape it.
 */
function slugifySite(raw: string): string | null {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^\w\s/-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^[/-]+|[/-]+$/g, "");
  if (!slug) return null;
  if (slug.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return slug;
}

/**
 * Runs vault-put.sh as `aaron` via sudo, feeding the secret only over stdin
 * (never as a CLI argument — those are visible to any local user via
 * `ps`/`/proc/<pid>/cmdline` for as long as the process runs). Resolves to
 * whether the script itself confirmed the write ("OK: <name>", exit 0) —
 * never assume success from a merely-successful spawn.
 */
function vaultPut(
  name: string,
  value: string,
  overwrite: boolean,
): Promise<{ ok: boolean; exists: boolean; message: string }> {
  return new Promise((resolve) => {
    const args = [VAULT_PUT_SCRIPT, name, ...(overwrite ? ["--overwrite"] : [])];
    const child = spawn("sudo", ["-H", "-u", VAULT_USER, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, WRITE_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exists: false, message: `Konnte vault-put.sh nicht starten: ${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Exit 6 / "EXISTS: <name>" is vault-put.sh's deliberate refusal to
      // silently overwrite an existing entry (see scripts/vault/vault-put.sh)
      // — distinct from a real write failure so the route can ask for
      // confirmation instead of reporting a 500.
      const exists = code === 6 && stdout.trim().startsWith("EXISTS:");
      const ok = code === 0 && stdout.trim().startsWith("OK:");
      resolve({
        ok,
        exists,
        message: ok || exists ? stdout.trim() : stderr.trim() || `vault-put.sh beendet mit Exit-Code ${code}`,
      });
    });

    child.stdin.write(value);
    child.stdin.end();
  });
}

vaultRouter.post("/entries", async (req, res) => {
  const parsed = entrySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const { site, username, password, note, overwrite } = parsed.data;

  const slug = slugifySite(site);
  if (!slug) {
    res.status(400).json({ error: "invalid_site" });
    return;
  }

  const lines = [`username: ${username?.trim() || "(keiner angegeben)"}`, `password: ${password}`];
  if (note?.trim()) lines.push(`notiz: ${note.trim()}`);
  const value = lines.join("\n") + "\n";

  const result = await vaultPut(slug, value, overwrite ?? false);
  if (result.exists) {
    res.status(409).json({ error: "exists", entry: slug });
    return;
  }
  if (!result.ok) {
    // `result.message` comes only from vault-put.sh's own stdout/stderr,
    // which never echoes the secret (see scripts/vault/vault-put.sh) — safe
    // to return and log as-is.
    res.status(500).json({ error: "vault_write_failed", message: result.message });
    return;
  }

  await appendAuditEntry({
    type: "vault_entry_saved",
    actor: getRemoteUser(req),
    detail: `${slug}${username?.trim() ? ` (${username.trim()})` : ""}`,
  });
  res.json({ ok: true, entry: slug });
});
