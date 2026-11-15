import express from "express";
import helmet from "helmet";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { authRouter } from "./auth/auth.routes.js";
import { requireAuth } from "./auth/auth.middleware.js";
import { projectsRouter } from "./projects/projects.routes.js";
import { pm2Router } from "./pm2/pm2.routes.js";
import { filesRouter } from "./files/files.routes.js";
import { securityRouter } from "./security/security.routes.js";
import { backupRouter } from "./backup/backup.routes.js";
import { systemRouter } from "./system.routes.js";
import { auditRouter } from "./audit/audit.routes.js";
import { ideaChatRouter, ideaChatAttachmentsRouter } from "./ideachat/ideachat.routes.js";
import { obsidianRouter } from "./obsidian/obsidian.routes.js";
import { automationRouter } from "./automation/automation.routes.js";
import { requireAutomationToken } from "./automation/automation.middleware.js";
import { emmyRouter, emmySendRouter } from "./emmy/emmy.routes.js";
import { emmyInboundRouter } from "./emmy/emmy-inbound.routes.js";
import { requireEmmyInboundToken } from "./emmy/emmy-inbound.middleware.js";
import { agentDecisionsRouter } from "./agent-decisions/agent-decisions.routes.js";
import { agentDecisionsInboundRouter } from "./agent-decisions/agent-decisions-inbound.routes.js";
import { emmySchedulerRouter } from "./emmy/emmy-scheduler.routes.js";
import { programsRouter } from "./programs/programs.routes.js";
import { vaultRouter } from "./vault/vault.routes.js";
import { pdfRouter } from "./pdf/pdf.routes.js";
import { programsProxyMiddleware } from "./programs/programs.proxy.js";
import { createFreigabeProxy } from "./freigabe/freigabe.proxy.js";
import { createTresorFreigabeProxy } from "./freigabe/tresor-freigabe.proxy.js";
import { apiRateLimiter } from "./rate-limit.js";
import { hasConnectedClients } from "./pty/pty.manager.js";
import { hostSessionHasClients } from "./pty/host-terminal.manager.js";
import { listActivities } from "./emmy/emmy-activity.js";

// Idea-chat attachments (documents/photos) arrive as base64 JSON (~33%
// larger than the raw file) — a request can carry several files at once, so
// this needs more headroom than the default body-size limit.
const IDEA_CHAT_ATTACHMENT_BODY_LIMIT = "40mb";

// Emmy chat attachments (any file type, up to 25mb each, up to 10 per send) —
// base64 JSON, same reasoning as the two limits above.
const EMMY_ATTACHMENT_BODY_LIMIT = "60mb";

// Emmy's reply text can run up to 300,000 chars (emmy-inbound.routes.ts's
// schema) for a full research report — comfortably under this so the JSON
// body parser never rejects a long report before Zod even sees it.
const EMMY_INBOUND_BODY_LIMIT = "2mb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  // Caddy terminates TLS on the Tailscale interface and proxies to this
  // process over loopback (see deploy/caddy/Caddyfile), so without this every
  // request's req.ip is 127.0.0.1 — which collapses the per-IP login backoff
  // (auth.routes.ts) and the /api rate limiter into one shared bucket: any
  // client hammering /login would lock out the real admin too, and every
  // failed-login audit entry would record "127.0.0.1" instead of where the
  // attempt actually came from. "loopback" trusts only a proxy on 127.0.0.1
  // to set X-Forwarded-For, so a remote client still can't spoof its own IP.
  app.set("trust proxy", "loopback");

  // Face-ID-Freigabe des Vorlesungs-Abgleichs (WebAuthn+PRF-Seite eines
  // aaron-Dienstes auf 127.0.0.1:4330) — vor dem allgemeinen /x-Proxy, hinter
  // derselben Authelia-Schranke (requireAuth). Siehe freigabe/freigabe.proxy.ts.
  app.use("/x/freigabe", requireAuth, createFreigabeProxy(config.FREIGABE_APP_URL));

  // Generalisierte Tresor-Freigabe (EIN Passkey, beliebiger Eintrag + feste
  // Aktion) — eigener aaron-Dienst auf 127.0.0.1:4331, unabhängig vom
  // ILU-spezifischen Dienst oben. Siehe freigabe/tresor-freigabe.proxy.ts.
  app.use("/x/tresor-freigabe", requireAuth, createTresorFreigabeProxy(config.TRESOR_FREIGABE_APP_URL));

  // Reverse proxy for the program UIs shown in the sidebar dashboard windows
  // (/x/aktien/… -> Streamlit, /x/ki-nachhilfe/… -> the Next.js Lernprogramm).
  // Mounted *before* helmet and any body parser: the proxied app must keep its
  // own response headers — helmet's X-Frame-Options: DENY + strict CSP would
  // otherwise land on the iframe document and break it (sad-page). requireAuth
  // is the same gate as the rest of the app (Authelia at the Caddy edge for
  // remote, open on the kiosk).
  app.use("/x", requireAuth, programsProxyMiddleware);

  // Everything served by this app is same-origin (the built SPA + our own
  // API/WS) — a strict, self-only CSP costs nothing here and blocks the
  // classic "inject a <script src=evil.com>" XSS payload outright. style-src
  // keeps 'unsafe-inline' because xterm.js sets inline style attributes for
  // cursor/cell positioning; that's a much lower-value CSP restriction than
  // script-src, so the trade-off is worth it rather than risking broken
  // terminal rendering.
  //
  // The two program UIs (Aktien Streamlit dashboard, KI-Nachhilfe
  // Lernprogramm) are shown in an iframe by the sidebar "Dashboards" tiles,
  // but they are reverse-proxied same-origin under /x/<id>/ (see
  // programs.proxy.ts), so no frame-src exception is needed here.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          manifestSrc: ["'self'"],
          workerSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          // The sidebar "Dashboards" tiles iframe the two program UIs, which
          // are reverse-proxied same-origin under /x/<id>/ — so 'self' is all
          // that's needed. Spelled out because it otherwise inherits from
          // default-src and is easy to miss.
          frameSrc: ["'self'"],
          // Must NOT upgrade: the kiosk loads this app over plain
          // http://127.0.0.1:4317 (see overlay-kiosk.service — physical
          // access, no HTTPS listener on loopback). With the default
          // upgrade-insecure-requests, the same-origin /x/<id>/ iframe URL
          // gets rewritten to https:// and fails → blank dashboard windows.
          // Remote access is HTTPS end-to-end via Caddy regardless.
          upgradeInsecureRequests: null,
        },
      },
      frameguard: { action: "deny" },
    }),
  );

  app.use("/api", apiRateLimiter);

  // Intentionally unauthenticated (a healthcheck pinger has no session), and
  // intentionally minimal — no version info, no project/process details.
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", uptimeSeconds: Math.floor(process.uptime()) });
  });

  // Also unauthenticated and deliberately minimal (booleans, nothing that
  // identifies which project or how many) — read by deploy/check-and-update.sh
  // over localhost, as root, before it restarts this very process. Without
  // this, every auto-update kills every open project terminal (and any
  // `claude` process running inside it) the moment new commits land, no
  // matter how frequently that happens. `activeSessions: true` means a
  // browser client is attached to a project *or* the host terminal right
  // now; a disconnected pty that is merely still alive does not count (see
  // hasConnectedClients).
  //
  // `emmyBusy: true` covers the other thing an auto-restart silently kills:
  // an Emmy chat turn in flight. A pm2 restart wipes emmy-activity's
  // in-memory "arbeitet daran" state with no trace (2026-09-12 — restarting
  // mid-turn during a scheduled auto-update left a chat with no reply and no
  // error, indistinguishable from the turn just never having been picked
  // up). listActivities() is exactly the state that would otherwise vanish
  // unannounced, so its emptiness is the right signal to gate the restart on.
  app.get("/api/health/terminals", (_req, res) => {
    res.json({
      activeSessions: hasConnectedClients() || hostSessionHasClients(),
      emmyBusy: listActivities().length > 0,
    });
  });

  // Own, larger body-size limit for idea-chat attachments — must be
  // registered (and consume the request body) before the default-limit
  // express.json() below, since only the first body parser a request
  // reaches ever gets to read the stream. Non-attachment idea-chat requests
  // hitting this prefix (e.g. POST /messages) simply fall through unmatched
  // to the protectedApi mount further down, body already parsed.
  app.use("/api/idea-chats", express.json({ limit: IDEA_CHAT_ATTACHMENT_BODY_LIMIT }), requireAuth, ideaChatAttachmentsRouter);

  // Emmy chat message-send + attachment download. Mounted at the "/chats"
  // subpath (not the "/api/emmy" prefix) so its session-auth middleware can't
  // shadow the token-gated "/api/emmy/inbound" callback mounted below. Own
  // larger body limit for attachments, before the default express.json — same
  // reasoning as the idea-chats mount above; unmatched requests (e.g. GET
  // /chats or CRUD) fall through to the protectedApi emmyRouter mount.
  app.use("/api/emmy/chats", express.json({ limit: EMMY_ATTACHMENT_BODY_LIMIT }), requireAuth, emmySendRouter);

  // Same reasoning as the emmy/chats mount above (must consume the body
  // before the default-limit express.json() below) — OpenClaw calling in to
  // deliver Emmy's reply has no browser session, so it authenticates with
  // its own Bearer token (EMMY_INBOUND_TOKEN) instead of a session cookie.
  // Mounted at the exact "/api/emmy/inbound" path (not the "/api/emmy"
  // prefix) so this token-gated middleware can't shadow the session-
  // authenticated "/api/emmy/messages" routes mounted below under protectedApi.
  app.use(
    "/api/emmy/inbound",
    express.json({ limit: EMMY_INBOUND_BODY_LIMIT }),
    requireEmmyInboundToken,
    emmyInboundRouter,
  );

  // Same trust boundary and token as the emmy inbound mount above — an agent
  // process reporting a decision has no browser session either. Own body
  // limit for headroom on the reasoning field (up to 20,000 chars, see
  // agent-decisions-inbound.routes.ts's schema).
  app.use(
    "/api/agent-decisions/inbound",
    express.json({ limit: "512kb" }),
    requireEmmyInboundToken,
    agentDecisionsInboundRouter,
  );

  app.use(express.json());
  app.use("/api", authRouter);

  // Token-authenticated, not session-cookie-authenticated — see
  // automation.middleware.ts. Deliberately its own mount, outside
  // protectedApi/requireAuth below.
  app.use("/api/automation", requireAutomationToken, automationRouter);

  // Hit by the overlay-emmy-scheduler systemd timer (via emmy-scheduler.cli.ts),
  // which has no browser session — same token/trust model as /api/automation
  // above, deliberately reusing requireAutomationToken rather than a new token.
  app.use("/api/emmy/scheduler", requireAutomationToken, emmySchedulerRouter);

  const protectedApi = express.Router();
  protectedApi.use(requireAuth);
  protectedApi.use("/projects", projectsRouter);
  protectedApi.use("/projects", pm2Router);
  protectedApi.use("/projects", filesRouter);
  protectedApi.use("/projects", obsidianRouter);
  protectedApi.use("/security", securityRouter);
  protectedApi.use("/backup", backupRouter);
  protectedApi.use("/system", systemRouter);
  protectedApi.use("/audit", auditRouter);
  protectedApi.use("/idea-chats", ideaChatRouter);
  protectedApi.use("/emmy", emmyRouter);
  protectedApi.use("/agent-decisions", agentDecisionsRouter);
  protectedApi.use("/programs", programsRouter);
  protectedApi.use("/vault", vaultRouter);
  protectedApi.use("/pdf", pdfRouter);
  app.use("/api", protectedApi);

  if (config.isProduction) {
    const webDist = path.resolve(__dirname, "../../web/dist");
    app.use(express.static(webDist));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  return app;
}
