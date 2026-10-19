import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestHandler } from "express";
import httpProxy from "http-proxy";

/**
 * Same-origin reverse proxy for the Vorlesungs-Abgleich "Face-ID-Freigabe"
 * page, mounted at `/x/freigabe` (behind requireAuth — Authelia at the Caddy
 * edge, same gate as the rest of the app).
 *
 * The page is a WebAuthn flow (Passkey + PRF): the browser encrypts the ILU
 * credentials with a key only Face ID can produce, and the service behind
 * this proxy (a systemd --user unit running as `aaron`, 127.0.0.1:4330,
 * scripts/nachhilfe/vorlesungs-abgleich/freigabe/ in the workspace repo)
 * stores only ciphertext. It deliberately lives outside this (unprivileged
 * `overlay`-user) process: the secret store is owned by `aaron`, and going
 * through a proxy instead of a sudo bridge (vault.routes.ts) needs no new
 * sudoers rule. The service verifies origin/rpId itself, so Host and Origin
 * headers are forwarded untouched (changeOrigin: false).
 *
 * Mounted BEFORE helmet and any body parser, like programs.proxy.ts: the
 * service sends its own strict CSP / no-store headers and must see the raw
 * request body.
 */
export function createFreigabeProxy(target: string): RequestHandler {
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
    out.end(`Freigabe-Dienst nicht erreichbar: ${(err as Error).message}`);
  });

  return (req, res) => {
    // Express strips the "/x/freigabe" mount prefix from req.url; the bare
    // path (no trailing slash) arrives as "/" too, so look at originalUrl to
    // keep relative asset/API URLs of the page resolving under /x/freigabe/.
    const original = new URL((req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/", "http://x");
    if (original.pathname === "/x/freigabe") {
      res.redirect(308, `/x/freigabe/${original.search}`);
      return;
    }
    proxy.web(req, res);
  };
}
