import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createTresorFreigabeProxy } from "./tresor-freigabe.proxy.js";

async function setup(requireHeader = true) {
  const seen: { url?: string; method?: string; body?: string; origin?: string }[] = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, body, origin: req.headers.origin as string | undefined });
      res.setHeader("Content-Security-Policy", "default-src 'none'");
      res.end("ok");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const app = express();
  // same shape as server.ts: gate first, proxy mounted before any body parser
  app.use("/x/tresor-freigabe", (req, res, next) => {
    if (requireHeader && !req.headers["remote-user"]) return void res.status(401).json({ error: "unauthenticated" });
    next();
  }, createTresorFreigabeProxy(target));
  const front = http.createServer(app);
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  return { base, seen, close: () => { front.close(); upstream.close(); } };
}

test("strips the /x/tresor-freigabe prefix, keeps query, body, Origin and the upstream CSP", async () => {
  const t = await setup();
  try {
    const get = await fetch(`${t.base}/x/tresor-freigabe/api/status?t=abc`, { headers: { "Remote-User": "aaron" } });
    assert.equal(await get.text(), "ok");
    assert.equal(get.headers.get("content-security-policy"), "default-src 'none'");
    const post = await fetch(`${t.base}/x/tresor-freigabe/api/freigabe/start`, {
      method: "POST",
      headers: { "Remote-User": "aaron", "Content-Type": "application/json", Origin: "https://server.example" },
      body: JSON.stringify({ token: "x" }),
    });
    assert.equal(post.status, 200);
    assert.equal(t.seen[0].url, "/api/status?t=abc");
    assert.equal(t.seen[1].url, "/api/freigabe/start");
    assert.equal(t.seen[1].body, '{"token":"x"}');
    assert.equal(t.seen[1].origin, "https://server.example");
  } finally { t.close(); }
});

test("bare /x/tresor-freigabe redirects to the trailing-slash URL and keeps the token query", async () => {
  const t = await setup();
  try {
    const r = await fetch(`${t.base}/x/tresor-freigabe?t=tok`, { redirect: "manual", headers: { "Remote-User": "aaron" } });
    assert.equal(r.status, 308);
    assert.equal(r.headers.get("location"), "/x/tresor-freigabe/?t=tok");
    assert.equal(t.seen.length, 0);
  } finally { t.close(); }
});

test("without Remote-User (no Authelia session) nothing reaches the service", async () => {
  const t = await setup();
  try {
    const r = await fetch(`${t.base}/x/tresor-freigabe/api/status`);
    assert.equal(r.status, 401);
    assert.equal(t.seen.length, 0);
  } finally { t.close(); }
});
