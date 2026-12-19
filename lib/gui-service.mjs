// Loopback page service for the "Grok 号池" page.
// Serves the sandboxed UI and its authenticated API:
//   - Web / Console SSO pools (import, list, delete, toggle)
//   - Grok Build migration (existing SSO -> OAuth flow into the `grok` provider)
// The page CSP forbids direct network access, so Magpie's page service proxies
// this loopback server (or the frame navigates to it on desktop). Assets are
// relative so it works both directly and behind Magpie's web proxy.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { convertSso, finishManual, parseInputLine, FlowError } from "./build/convert.mjs";
import { listGrokAccounts, registerAccount } from "./build/store.mjs";
import {
  loadClashConfig,
  listClashNodes,
  testClashNodes,
  getClashCurrent,
  selectClashNode,
  timezoneForNode,
} from "./build/clash.mjs";
import {
  WEB_PROVIDER,
  CONSOLE_PROVIDER,
  POOL_PROVIDERS,
  safeErrorMessage,
  sleep,
  parseImportText as parseBuildText,
} from "./common.mjs";
import { listAccounts, removeAccount, setAccountDisabled, upsertAccount } from "./pool.mjs";
import { validateWebSso } from "./web-client.mjs";
import { validateConsoleSso } from "./console-client.mjs";

export const GUI_PORT = 37987;
const GUI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../gui");
const MAX_BODY = 2 << 20;
const MAX_ACCOUNTS = 500;

const buildJobs = new Map();
const poolJobs = new Map();

function readPageFile(name) {
  return readFileSync(join(GUI_DIR, name), "utf8");
}

function configRoot() {
  return process.env.XDG_CONFIG_HOME || join(process.env.HOME || "/tmp", ".config");
}

function sessionFile() {
  return join(configRoot(), "magpie", "grok-pool-service.json");
}

function loadSessionToken() {
  const file = sessionFile();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed.token === "string" && /^[0-9a-f]{32,128}$/.test(parsed.token) && Number(parsed.expires) > Date.now() + 60_000) {
      return parsed.token;
    }
  } catch {}
  const token = randomBytes(24).toString("hex");
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ token, expires: Date.now() + 24 * 60 * 60 * 1000 }) + "\n", { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch {}
  } catch {}
  return token;
}

function systemTimezone() {
  try {
    const t = readFileSync("/etc/timezone", "utf8").trim();
    if (t) return t;
  } catch {}
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function setBaseHeaders(res, origin, localHost) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (origin === "null" || origin === `http://${localHost}`) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-GB-Session");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.setHeader("Vary", "Origin");
  }
}

function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Build migration (existing SSO -> Grok Build OAuth -> `grok` provider)
// ---------------------------------------------------------------------------
async function createBuildJob(client, entries, { concurrency = 1, exitMode = "direct", pauseThreshold = 2 } = {}) {
  if (entries.length > MAX_ACCOUNTS) throw new Error(`一次最多 ${MAX_ACCOUNTS} 个账号`);
  let clash = null;
  if (exitMode === "clash") {
    const cfg = loadClashConfig();
    if (!cfg) throw new Error("Clash 轮换未配置（缺少 grok-pool-clash.json）");
    let nodes = await testClashNodes(cfg).catch(() => listClashNodes(cfg));
    if (!nodes.length) throw new Error("Clash 分组里没有可用节点");
    const original = await getClashCurrent(cfg).catch(() => "");
    clash = { cfg, nodes, index: 0, original };
  }
  const threshold = Math.max(1, Math.min(10, Number(pauseThreshold) || 2));
  const job = {
    id: randomBytes(8).toString("hex"),
    total: entries.length,
    done: 0,
    finished: false,
    paused: false,
    pauseReason: "",
    consecutiveVerification: 0,
    threshold,
    exitMode: clash ? "clash" : "direct",
    startedAt: Date.now(),
    items: entries.map((e, index) => ({
      index,
      line: e.line,
      hint: e.hint,
      email: e.hint || "",
      node: clash ? "" : "直连",
      status: "pending",
      message: "",
      userCode: "",
      confirmUrl: "",
    })),
    manual: new Map(),
    entries: entries.map((e, index) => ({ ...e, index })),
    clash,
  };
  buildJobs.set(job.id, job);
  if (buildJobs.size > 20) {
    const old = [...buildJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (buildJobs.size > 20) buildJobs.delete(old.shift().id);
  }
  const effectiveConcurrency = clash ? 1 : Math.max(1, Math.min(5, Number(concurrency) || 1));
  runBuildJob(job, client, effectiveConcurrency).catch((err) => {
    job.finished = true;
    job.finishedAt = Date.now();
    job.error = safeErrorMessage(err);
  });
  return job;
}

async function runBuildJob(job, client, concurrency) {
  const queue = job.entries.slice();
  const worker = async () => {
    for (;;) {
      if (job.paused) return;
      const entry = queue.shift();
      if (!entry) return;
      const item = job.items[entry.index];
      const hintEmail = String(entry.hint || "").trim().toLowerCase();
      if (hintEmail && listGrokAccounts().some((a) => String(a.email || "").trim().toLowerCase() === hintEmail)) {
        item.email = entry.hint;
        item.status = "skipped";
        item.message = "已在已有 Grok（Build）供应商中，跳过";
        job.consecutiveVerification = 0;
        job.done++;
        continue;
      }
      let proxy = "";
      let timezone = "";
      let nodeName = "直连";
      if (job.clash) {
        try {
          nodeName = job.clash.nodes[job.clash.index % job.clash.nodes.length];
          job.clash.index++;
          await selectClashNode(job.clash.cfg, nodeName);
          proxy = job.clash.cfg.proxy;
          timezone = timezoneForNode(nodeName) || "UTC";
          await sleep(350);
        } catch (err) {
          item.status = "error";
          item.message = `切换 Clash 节点失败: ${safeErrorMessage(err).slice(0, 160)}`;
          item.node = nodeName;
          job.done++;
          continue;
        }
      } else {
        timezone = systemTimezone();
      }
      item.node = nodeName;
      try {
        const record = await convertSso(entry.hint, entry.sso, { timeoutMs: 90000, proxy, timezone });
        const reg = await registerAccount(client, record);
        item.email = record.email || entry.hint || "";
        item.status = "ok";
        item.message = `已加入（${reg.key}）`;
      } catch (err) {
        const code = err instanceof FlowError ? err.code : "error";
        if (code === "browser_verification" && err?.deviceCode) {
          item.status = "manual";
          item.userCode = err.userCode || "";
          item.confirmUrl = err.deviceUrl || "";
          item.message = "SSO 有效，需在浏览器手动确认";
          job.manual.set(entry.index, {
            deviceCode: err.deviceCode,
            userCode: err.userCode || "",
            hint: entry.hint || "",
            proxy,
            node: nodeName,
          });
        } else {
          item.status = code;
          item.message = safeErrorMessage(err).slice(0, 300);
        }
      }
      if (item.status === "browser_verification" || item.status === "manual") {
        job.consecutiveVerification++;
        if (job.consecutiveVerification >= job.threshold) {
          job.paused = true;
          job.pauseReason = `连续 ${job.consecutiveVerification} 个账号需要浏览器确认，已暂停（可在浏览器确认或换出口后继续）`;
        }
      } else {
        job.consecutiveVerification = 0;
      }
      job.done++;
    }
  };
  const workers = [];
  for (let w = 0; w < concurrency; w++) workers.push(worker());
  try {
    await Promise.all(workers);
  } finally {
    if (job.paused) {
      for (const it of job.items) {
        if (it.status === "pending") {
          it.status = "paused";
          it.message = "已暂停（未执行）";
        }
      }
    }
    job.finished = true;
    job.finishedAt = Date.now();
    if (job.clash?.original) await selectClashNode(job.clash.cfg, job.clash.original).catch(() => {});
  }
}

function buildJobPayload(job) {
  return {
    id: job.id,
    total: job.total,
    done: job.done,
    finished: job.finished,
    paused: job.paused,
    pauseReason: job.pauseReason || "",
    threshold: job.threshold,
    exitMode: job.exitMode,
    error: job.error || "",
    items: job.items.map(({ index, line, hint, email, node, status, message, userCode, confirmUrl }) => ({
      index, line, hint, email, node, status, message, userCode, confirmUrl,
    })),
  };
}

// ---------------------------------------------------------------------------
// Web / Console pool jobs
// ---------------------------------------------------------------------------
function poolJobPayload(job) {
  return {
    id: job.id,
    provider: job.provider,
    total: job.total,
    done: job.done,
    finished: job.finished,
    error: job.error || "",
    items: job.items.map(({ index, line, hint, email, status, message, key }) => ({
      index, line, hint, email, status, message, key,
    })),
  };
}

async function createPoolJob(client, provider, entries, { concurrency = 1 } = {}) {
  if (!POOL_PROVIDERS.has(provider)) throw new Error("未知的号池类型");
  if (entries.length > MAX_ACCOUNTS) throw new Error(`一次最多 ${MAX_ACCOUNTS} 个账号`);
  const validate = provider === WEB_PROVIDER ? validateWebSso : validateConsoleSso;
  const job = {
    id: randomBytes(8).toString("hex"),
    provider,
    total: entries.length,
    done: 0,
    finished: false,
    startedAt: Date.now(),
    items: entries.map((e, index) => ({
      index,
      line: e.line,
      hint: e.hint || "",
      email: e.hint || "",
      status: "pending",
      message: "",
      key: "",
    })),
    entries: entries.map((e, index) => ({ ...e, index })),
  };
  poolJobs.set(job.id, job);
  if (poolJobs.size > 20) {
    const old = [...poolJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (poolJobs.size > 20) poolJobs.delete(old.shift().id);
  }
  const existingEmails = new Set(listAccounts(provider).map((a) => a.email.toLowerCase()).filter(Boolean));
  runPoolJob(job, validate, existingEmails, Math.max(1, Math.min(3, Number(concurrency) || 1)), client).catch((err) => {
    job.finished = true;
    job.error = safeErrorMessage(err);
  });
  return job;
}

async function runPoolJob(job, validate, existingEmails, concurrency, client) {
  const queue = job.entries.slice();
  const worker = async () => {
    for (;;) {
      const entry = queue.shift();
      if (!entry) return;
      const item = job.items[entry.index];
      const hintEmail = String(entry.hint || "").trim().toLowerCase();
      if (hintEmail && hintEmail.includes("@") && existingEmails.has(hintEmail)) {
        item.email = entry.hint;
        item.status = "skipped";
        item.message = `已在 ${job.provider} 号池中，跳过`;
        job.done++;
        continue;
      }
      try {
        const record = await validate(entry.sso, { timeoutMs: 20000 });
        const email = String(record.email || entry.hint || "").trim();
        if (email && existingEmails.has(email.toLowerCase())) {
          item.email = email;
          item.status = "skipped";
          item.message = `该邮箱已在 ${job.provider} 号池中，跳过`;
          job.done++;
          continue;
        }
        const { key } = await upsertAccount(client, job.provider, {
          sso: entry.sso,
          email,
          userId: record.userId || "",
          tier: record.tier || "",
          cursorMerged: record.cursorMerged === true,
        });
        if (email) existingEmails.add(email.toLowerCase());
        item.email = email || entry.hint || "";
        item.key = key;
        item.status = "ok";
        item.message = `已加入（${key}）`;
      } catch (err) {
        item.status = err?.code || "error";
        if (item.status === "unauthorized") item.message = "SSO 失效";
        else if (item.status === "unlinked") item.message = safeErrorMessage(err);
        else item.message = safeErrorMessage(err);
      }
      job.done++;
    }
  };
  const workers = [];
  for (let w = 0; w < concurrency; w++) workers.push(worker());
  try {
    await Promise.all(workers);
  } finally {
    job.finished = true;
    job.finishedAt = Date.now();
  }
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------
function createHandler(client, cap, port) {
  const localHost = `127.0.0.1:${port}`;
  return async (req, res) => {
    const origin = req.headers.origin;
    setBaseHeaders(res, origin, localHost);
    const allowedOrigin = !origin || origin === "null" || origin === `http://${localHost}`;
    if (req.headers.host !== localHost) {
      json(res, 403, { error: "invalid local service host" });
      return;
    }
    if (!allowedOrigin) {
      json(res, 403, { error: "origin not allowed" });
      return;
    }
    const url = new URL(req.url || "/", `http://${localHost}`);
    const path = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && path === "/ui/") {
      res.writeHead(302, { Location: "../ui" });
      res.end();
      return;
    }
    if (req.method === "GET" && path === "/ui") {
      let html = readPageFile("app.html").replaceAll("__GB_SESSION__", cap);
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'self' http://${localHost}; ` +
          `style-src 'self' http://${localHost} 'unsafe-inline'; ` +
          `connect-src 'self' http://${localHost}; img-src 'self' http://${localHost} data:; ` +
          `font-src 'self' http://${localHost}; base-uri 'none'; object-src 'none'; form-action 'none'`,
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && (
      path === "/assets/app.js" || path === "/assets/style.css" ||
      path === "/ui/assets/app.js" || path === "/ui/assets/style.css"
    )) {
      const isJs = path.endsWith(".js");
      const name = isJs ? "app.js" : "style.css";
      res.writeHead(200, { "Content-Type": isJs ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8" });
      res.end(readPageFile(name));
      return;
    }
    if (req.method === "GET" && path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!path.startsWith("/api/")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    if (String(req.headers["x-gb-session"] || "") !== cap) {
      json(res, 403, { error: "页面会话已失效，请重新打开插件页面" });
      return;
    }

    // ---- Web / Console pool API ----
    if (req.method === "GET" && path === "/api/pool") {
      const provider = url.searchParams.get("provider") || "";
      if (!POOL_PROVIDERS.has(provider)) {
        json(res, 400, { error: "provider 参数无效" });
        return;
      }
      json(res, 200, { provider, accounts: listAccounts(provider) });
      return;
    }
    if (req.method === "POST" && path === "/api/pool/import") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const provider = String(body.provider || "");
        if (!POOL_PROVIDERS.has(provider)) {
          json(res, 400, { error: "provider 参数无效" });
          return;
        }
        const entries = parseBuildText(body.text);
        if (!entries.length) {
          json(res, 400, { error: "没有找到有效的 SSO 行（格式：账号|密码|sso）" });
          return;
        }
        const job = await createPoolJob(client, provider, entries, { concurrency: body.concurrency });
        json(res, 200, { jobId: job.id, total: job.total });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "GET" && path === "/api/pool/job") {
      const job = poolJobs.get(url.searchParams.get("id") || "");
      if (!job) {
        json(res, 404, { error: "job not found" });
        return;
      }
      json(res, 200, poolJobPayload(job));
      return;
    }
    if (req.method === "POST" && path === "/api/pool/delete") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const provider = String(body.provider || "");
        const key = String(body.key || "");
        if (!POOL_PROVIDERS.has(provider)) throw new Error("provider 参数无效");
        await removeAccount(client, provider, key);
        json(res, 200, { ok: true, accounts: listAccounts(provider) });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "POST" && path === "/api/pool/toggle") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const provider = String(body.provider || "");
        const key = String(body.key || "");
        if (!POOL_PROVIDERS.has(provider)) throw new Error("provider 参数无效");
        await setAccountDisabled(client, provider, key, body.disabled === true);
        json(res, 200, { ok: true, accounts: listAccounts(provider) });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }

    // ---- Build migration API (unchanged behavior, separate key space) ----
    if (req.method === "GET" && path === "/api/accounts") {
      json(res, 200, { accounts: listGrokAccounts() });
      return;
    }
    if (req.method === "GET" && path === "/api/config") {
      let clash = { available: false, nodes: 0, group: "" };
      try {
        const cfg = loadClashConfig();
        if (cfg) {
          const nodes = await listClashNodes(cfg);
          clash = { available: nodes.length > 0, nodes: nodes.length, group: cfg.group };
        }
      } catch (err) {
        clash = { available: false, nodes: 0, group: "", error: safeErrorMessage(err) };
      }
      json(res, 200, { clash, defaultPauseThreshold: 2 });
      return;
    }
    if (req.method === "POST" && (path === "/api/import" || path === "/api/build/import")) {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const entries = parseBuildText(body.text);
        if (!entries.length) {
          json(res, 400, { error: "没有找到有效的 SSO 行（格式：账号|密码|sso）" });
          return;
        }
        const job = await createBuildJob(client, entries, {
          concurrency: body.concurrency,
          exitMode: body.exitMode === "clash" ? "clash" : "direct",
          pauseThreshold: body.pauseThreshold,
        });
        json(res, 200, { jobId: job.id, total: job.total });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "POST" && (path === "/api/resume" || path === "/api/build/resume")) {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const old = buildJobs.get(body.id || "");
        if (!old) {
          json(res, 404, { error: "job not found" });
          return;
        }
        const remaining = old.entries
          .filter((e) => ["paused", "pending", "browser_verification"].includes(old.items[e.index]?.status))
          .map(({ line, hint, sso }) => ({ line, hint, sso }));
        if (!remaining.length) {
          json(res, 400, { error: "没有剩余账号" });
          return;
        }
        const job = await createBuildJob(client, remaining, {
          concurrency: body.concurrency || 1,
          exitMode: body.exitMode === "clash" ? "clash" : "direct",
          pauseThreshold: body.pauseThreshold || old.threshold,
        });
        json(res, 200, { jobId: job.id, total: job.total });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "POST" && (path === "/api/finish-manual" || path === "/api/build/finish-manual")) {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const job = buildJobs.get(body.id || "");
        if (!job) {
          json(res, 404, { error: "job not found" });
          return;
        }
        const index = Number(body.index);
        const item = job.items[index];
        const manual = job.manual?.get(index);
        if (!item || !manual) {
          json(res, 400, { error: "该账号没有待确认的浏览器授权" });
          return;
        }
        if (item.status === "ok") {
          json(res, 200, buildJobPayload(job));
          return;
        }
        const record = await finishManual(manual.deviceCode, {
          proxy: manual.proxy || "",
          timeoutMs: 25000,
          hint: manual.hint,
        });
        const reg = await registerAccount(client, record);
        item.email = record.email || item.hint || "";
        item.status = "ok";
        item.message = `已确认并加入（${reg.key}）`;
        json(res, 200, buildJobPayload(job));
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "GET" && (path === "/api/job" || path === "/api/build/job")) {
      const job = buildJobs.get(url.searchParams.get("id") || "");
      if (!job) {
        json(res, 404, { error: "job not found" });
        return;
      }
      json(res, 200, buildJobPayload(job));
      return;
    }
    json(res, 404, { error: "not found" });
  };
}

export function startPageService({ port = GUI_PORT, client } = {}) {
  const cap = loadSessionToken();
  const handler = createHandler(client, cap, port);
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      try { json(res, 500, { error: safeErrorMessage(err) }); } catch {}
    });
  });
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const listen = () => {
      server.once("error", (err) => {
        if (err?.code === "EADDRINUSE" && attempts < 10) {
          attempts++;
          setTimeout(listen, 500);
          return;
        }
        reject(err);
      });
      server.listen(port, "127.0.0.1", () => resolve(server));
    };
    listen();
  });
}

export { parseInputLine };
