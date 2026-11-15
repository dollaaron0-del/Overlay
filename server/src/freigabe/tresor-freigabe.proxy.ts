import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestHandler } from "express";
import httpProxy from "http-proxy";

/**
 * Same-origin reverse proxy for the generalized "Tresor-Freigabe" page,
 * mounted at `/x/tresor-freigabe` (behind requireAuth — Authelia at the Caddy
 * edge, same gate as the rest of the app).
 *
 * Sibling of freigabe.proxy.ts (the ILU-specific Vorlesungs-Abgleich flow,
 * port 4330, unchanged) — this proxies a SEPARATE service (systemd --user
 * unit `tresor-freigabe.service`, 127.0.0.1:4331, user `aaron`,
 * scripts/vault/freigabe/ in the workspace repo) that handles Face-ID
 * (WebAuthn + PRF) encryption/decryption for ANY vault entry + an allow-
 * listed action, not just the one ILU use case. It deliberately lives
 * outside this (unprivileged `overlay`-user) process for the same reason as
 * freigabe.proxy.ts: the secret store is owned by `aaron`, and a proxy needs
 * no new sudoers rule. The service verifies origin/rpId itself, so Host and
 * Origin headers are forwarded untouched (changeOrigin: false).
 *
 * Mounted BEFORE helmet and any body parser, like freigabe.proxy.ts: the
 * service sends its own strict CSP / no-store headers and must see the raw
 * request body.
 */
export function createTresorFreigabeProxy(target: string): RequestHandler {
  const proxy = httpProxy.createProxyServer({
    target,
    changeOrigin: false,
    xfwd: true,
    proxyTimeout: 30_000,
  });

  proxy.on("error", (err, _req, res) => {
    const out = res as ServerResponse;
    if (!out.headersSent) {
      out.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    }
    out.end(`Tresor-Freigabe-Dienst nicht erreichbar: ${(err as Error).message}`);
  });

  return (req, res) => {
    // Express strips the "/x/tresor-freigabe" mount prefix; the bare path
    // (no trailing slash) arrives as "/" too, so look at originalUrl to keep
    // relative asset/API URLs of the page resolving under /x/tresor-freigabe/.
    const original = new URL((req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/", "http://x");
    if (original.pathname === "/x/tresor-freigabe") {
      res.redirect(308, `/x/tresor-freigabe/${original.search}`);
      return;
    }
    proxy.web(req, res);
  };
}
