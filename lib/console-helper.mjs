// Persistent Chromium helper for Grok Console (console.x.ai).
// Grok Console sits behind Cloudflare, which rejects Node/Bun TLS fingerprints
// even with a valid cf_clearance cookie. Requests therefore run inside a real
// Chromium page context (Playwright) that shares the account's SSO cookies.
// Spawned by lib/console-client.mjs under xvfb-run; speaks JSON lines on
// stdin/stdout. Never prints SSO tokens or response secrets.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(join(dirname(fileURLToPath(import.meta.url)), "../vendor/playwright-core"));

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";
const ALLOWED_HOSTS = new Set(["console.x.ai", "grok.com", "www.grok.com"]);
const MAX_CHROME = process.env.GROK_CONSOLE_CHROME || "/usr/bin/chromium";
const MAX_CONTEXTS = 3;
const HEADLESS = process.env.GROK_CONSOLE_HEADLESS === "1";

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
// Playwright / site logs must never corrupt the JSON protocol on stdout.
const origLog = console.log;
for (const k of ["log", "info", "warn", "error", "debug"]) {
  console[k] = (...args) => { try { process.stderr.write(args.map(String).join(" ") + "\n"); } catch {} };
}
void origLog;

function systemTimezone() {
  try {
    const t = readFileSync("/etc/timezone", "utf8").trim();
    if (t) return t;
  } catch {}
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function sanitize(text) {
  return String(text ?? "")
    .replace(/sso(?:-rw)?=[^;\s]+/gi, "sso=<redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<token>")
    .slice(0, 500);
}

let browser = null;
const contexts = new Map(); // accountKey -> { ctx, page, sso, lastUsed }
const streams = new Map(); // rid -> { id }

async function ensureBrowser() {
  if (browser && browser.isConnected?.()) return browser;
  browser = await chromium.launch({
    executablePath: MAX_CHROME,
    headless: HEADLESS,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled", "--lang=en-US"],
  });
  return browser;
}

async function closeContext(key) {
  const entry = contexts.get(key);
  if (!entry) return;
  contexts.delete(key);
  try { await entry.page?.close?.(); } catch {}
  try { await entry.ctx?.close?.(); } catch {}
}

async function evictIfNeeded() {
  while (contexts.size >= MAX_CONTEXTS) {
    const oldest = [...contexts.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!oldest) break;
    await closeContext(oldest[0]);
  }
}

async function waitForConsole(page, timeoutMs = 35000) {
  const end = Date.now() + timeoutMs;
  let lastTitle = "";
  let seenApp = 0;
  while (Date.now() < end) {
    await page.waitForTimeout(1000);
    let url = "";
    let title = "";
    let body = "";
    let hasClearance = false;
    try { url = page.url(); } catch {}
    try { title = await page.title(); } catch {}
    try {
      body = (await page.locator("body").innerText({ timeout: 1500 }).catch(() => "")).replace(/\s+/g, " ").slice(0, 800);
    } catch {}
    try {
      const cookies = await page.context().cookies("https://console.x.ai");
      hasClearance = cookies.some((c) => c.name === "cf_clearance" && c.value);
    } catch {}
    lastTitle = title;
    const lower = `${title} ${body}`.toLowerCase();
    if (lower.includes("just a moment") || lower.includes("checking your browser") || lower.includes("please stand by")) continue;
    if (lower.includes("sorry, you have been blocked") || lower.includes("unable to access")) {
      throw new Error("Cloudflare 拒绝了 console.x.ai 访问（出口 IP 或浏览器验证被拦截）");
    }
    if (url.startsWith("https://console.x.ai") && body.trim().length > 20) {
      seenApp++;
      if (hasClearance && seenApp >= 3) {
        await page.waitForTimeout(1500);
        return { url, title };
      }
    }
  }
  throw new Error(`console.x.ai 未能通过 Cloudflare 验证（最后标题：${sanitize(lastTitle)}）`);
}

async function openAccount(accountKey, sso, options = {}) {
  const cleanSso = String(sso || "").trim();
  if (!cleanSso) throw new Error("missing sso");
  const existing = contexts.get(accountKey);
  if (existing && existing.sso === cleanSso && existing.page && !existing.page.isClosed()) {
    existing.lastUsed = Date.now();
    return existing;
  }
  if (existing) await closeContext(accountKey);
  await evictIfNeeded();
  const b = await ensureBrowser();
  // One browser at a time per box; the context stays detached from any other profile.
  const ctxOptions = {
    userAgent: UA,
    locale: "en-US",
    timezoneId: systemTimezone(),
    viewport: { width: 1366, height: 900 },
    screen: { width: 1366, height: 900 },
  };
  if (options.proxy) ctxOptions.proxy = { server: String(options.proxy) };
  const ctx = await b.newContext(ctxOptions);
  await ctx.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
      window.chrome = window.chrome || { runtime: {} };
    } catch {}
  });
  await ctx.addCookies([
    { name: "sso", value: cleanSso, domain: ".x.ai", path: "/" },
    { name: "sso-rw", value: cleanSso, domain: ".x.ai", path: "/" },
    { name: "sso", value: cleanSso, domain: ".grok.com", path: "/" },
    { name: "sso-rw", value: cleanSso, domain: ".grok.com", path: "/" },
  ]);
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.dismiss().catch(() => {}));
  await page.goto("https://console.x.ai/", { waitUntil: "domcontentloaded", timeout: 45000 });
  const info = await waitForConsole(page);
  await page.exposeFunction("__magpieEmit", (payload) => {
    try {
      const st = streams.get(payload?.rid);
      if (!st) return;
      if (payload.event === "head") out({ id: st.id, event: "head", status: payload.status, headers: payload.headers || {}, url: payload.url || "" });
      else if (payload.event === "chunk") out({ id: st.id, event: "chunk", data: String(payload.data || "") });
      else if (payload.event === "end") out({ id: st.id, event: "end" });
      else if (payload.event === "error") out({ id: st.id, event: "error", message: sanitize(payload.message) });
    } catch {}
  });
  const entry = { ctx, page, sso: cleanSso, lastUsed: Date.now(), url: info.url, title: info.title };
  contexts.set(accountKey, entry);
  return entry;
}

async function doRequest(command) {
  const entry = contexts.get(command.accountKey);
  if (!entry || !entry.page || entry.page.isClosed()) throw new Error("account page is not open");
  entry.lastUsed = Date.now();
  let target;
  try { target = new URL(command.url); } catch { throw new Error("invalid request url"); }
  if (target.protocol !== "https:" || !ALLOWED_HOSTS.has(target.hostname.toLowerCase())) {
    throw new Error(`refused request host ${target.hostname}`);
  }
  const method = String(command.method || "GET").toUpperCase();
  const payload = {
    url: target.toString(),
    method,
    headers: command.headers && typeof command.headers === "object" ? command.headers : {},
    ...(command.bodyB64 ? { bodyB64: String(command.bodyB64) } : {}),
    ...(command.bodyText !== undefined ? { bodyText: String(command.bodyText) } : {}),
    redirect: command.redirect || "follow",
  };
  if (command.stream) {
    const rid = command.rid;
    const p = entry.page.evaluate(async (r) => {
      const opts = { method: r.method, headers: r.headers || {}, credentials: "include", redirect: r.redirect || "follow" };
      if (r.bodyB64) {
        const bin = atob(r.bodyB64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        opts.body = arr;
      } else if (r.bodyText !== undefined) opts.body = r.bodyText;
      const emit = (payload) => Promise.resolve(window.__magpieEmit(payload)).catch(() => {});
      try {
        const res = await fetch(r.url, opts);
        const headers = {};
        try { res.headers.forEach((v, k) => { headers[k] = v; }); } catch {}
        await emit({ rid: r.rid, event: "head", status: res.status, headers, url: res.url });
        if (!res.body) {
          const text = await res.text().catch(() => "");
          if (text) await emit({ rid: r.rid, event: "chunk", data: text });
          await emit({ rid: r.rid, event: "end" });
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = dec.decode(value, { stream: true });
          if (text) await emit({ rid: r.rid, event: "chunk", data: text });
        }
        const tail = dec.decode();
        if (tail) await emit({ rid: r.rid, event: "chunk", data: tail });
        await emit({ rid: r.rid, event: "end" });
      } catch (err) {
        await emit({ rid: r.rid, event: "error", message: String(err?.message || err) });
      }
    }, { ...payload, rid }).catch(() => {});
    // The evaluate promise resolves after the stream ends; errors are emitted in-page.
    void p;
    return null;
  }
  return await entry.page.evaluate(async (r) => {
    const opts = { method: r.method, headers: r.headers || {}, credentials: "include", redirect: r.redirect || "follow" };
    if (r.bodyB64) {
      const bin = atob(r.bodyB64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      opts.body = arr;
    } else if (r.bodyText !== undefined) opts.body = r.bodyText;
    try {
      const res = await fetch(r.url, opts);
      const headers = {};
      try { res.headers.forEach((v, k) => { headers[k] = v; }); } catch {}
      const text = await res.text();
      return { status: res.status, headers, url: res.url, text };
    } catch (err) {
      return { error: String(err?.message || err) };
    }
  }, payload);
}

async function handle(command) {
  const id = command?.id;
  try {
    if (command.op === "open") {
      const entry = await openAccount(command.accountKey, command.sso, { proxy: command.proxy || "" });
      let active = "";
      try { active = entry.page.url(); } catch {}
      out({ id, ok: true, result: { url: active } });
      return;
    }
    if (command.op === "request") {
      if (command.stream) {
        streams.set(command.rid, { id });
        await doRequest(command);
        // Stream response messages continue asynchronously; don't answer id here.
        return;
      }
      const result = await doRequest(command);
      out({ id, ok: true, result });
      return;
    }
    if (command.op === "close") {
      if (command.accountKey) await closeContext(command.accountKey);
      else {
        for (const k of [...contexts.keys()]) await closeContext(k);
      }
      out({ id, ok: true, result: true });
      return;
    }
    if (command.op === "shutdown") {
      out({ id, ok: true, result: true });
      await shutdown();
      return;
    }
    out({ id, ok: false, error: "unknown op" });
  } catch (err) {
    if (command?.stream && command?.rid) {
      const st = streams.get(command.rid);
      streams.delete(command.rid);
      if (st) out({ id: st.id, event: "error", message: sanitize(err?.message || err) });
    } else {
      out({ id, ok: false, error: sanitize(err?.message || err) });
    }
  }
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  for (const key of [...contexts.keys()]) await closeContext(key);
  try { await browser?.close?.(); } catch {}
  browser = null;
  setTimeout(() => process.exit(0), 50);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\n");
    if (at < 0) break;
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    void handle(command);
  }
});
process.stdin.on("end", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
process.on("uncaughtException", (err) => {
  try { process.stderr.write("console-helper: " + sanitize(err?.stack || err) + "\n"); } catch {}
});
process.on("unhandledRejection", (err) => {
  try { process.stderr.write("console-helper: " + sanitize(err?.stack || err) + "\n"); } catch {}
});
