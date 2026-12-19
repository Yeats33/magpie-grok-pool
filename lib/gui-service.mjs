// Loopback page service for the "Grok 号池" page.
// Serves the sandboxed UI and its authenticated API with TWO pools:
//   - SSO 号池: grok-web + grok-console SSO accounts (import/delete/toggle)
//   - Build 号池: existing grok / grok#... accounts (read-only list)
// Migration converts selected SSO-pool accounts into the existing Build
// provider through the original Xvfb Chromium / Clash / manual-confirm flow,
// keeping the SSO accounts intact and recording migratedKey/email/time.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  providerOfKey,
  safeErrorMessage,
  sleep,
  parseImportText,
} from "./common.mjs";
import {
  listAccounts,
  listAllAccounts,
  getAccountDetail,
  removeAccount,
  setAccountDisabled,
  upsertAccount,
  withMigrationStatus,
  markAccountMigrated,
  aggregateAccounts,
  identityOfAccount,
} from "./pool.mjs";
import { validateWebSso } from "./web-client.mjs";
import { validateConsoleSso } from "./console-client.mjs";

export const GUI_PORT = 37987;
const GUI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../gui");
const MAX_BODY = 2 << 20;
const MAX_ACCOUNTS = 500;

const importJobs = new Map();
const migrateJobs = new Map();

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
// Read-only Build list + SSO list with migration association
// ---------------------------------------------------------------------------
function buildAccountsWithStatus() {
  const now = Date.now();
  return listGrokAccounts().map((a) => {
    const expires = Number(a.expires) || 0;
    let status = "已配置";
    if (expires > 0) status = expires <= now ? "已过期" : "有效";
    return { ...a, expires, status };
  });
}

function findBuildByEmail(email) {
  const want = String(email || "").trim().toLowerCase();
  if (!want) return null;
  return buildAccountsWithStatus().find((b) => String(b.email || "").trim().toLowerCase() === want) || null;
}

function ssoAccountsWithStatus() {
  return aggregateAccounts(listAllAccounts(), buildAccountsWithStatus());
}

// Resolve a request target (merged id, any provider key, or email) to the
// aggregated SSO account entry.
function findSsoGroup({ id, key, email } = {}) {
  const groups = ssoAccountsWithStatus();
  const rawId = String(id || "").trim();
  if (rawId) {
    const hit = groups.find((g) => g.id === rawId);
    if (hit) return hit;
  }
  const rawKey = String(key || "").trim();
  if (rawKey) {
    const hit = groups.find((g) => g.keys.includes(rawKey));
    if (hit) return hit;
    // allow key itself to be a group id (email:... / key:...)
    const byId = groups.find((g) => g.id === rawKey);
    if (byId) return byId;
  }
  const rawEmail = String(email || "").trim().toLowerCase();
  if (rawEmail) {
    const hit = groups.find((g) => String(g.email || "").trim().toLowerCase() === rawEmail);
    if (hit) return hit;
  }
  return null;
}

function targetKeysFor(group, body = {}) {
  const channel = typeof body.channel === "string" ? body.channel.toLowerCase() : "";
  if (channel === "web" || channel === "console") {
    const ch = group.channels[channel];
    if (!ch) throw new Error(`该账号没有 ${channel === "web" ? "Web" : "Console"} 通道凭据`);
    return [ch.key];
  }
  // explicit provider key + per-channel scope
  if (body.scope === "channel" && typeof body.key === "string") {
    if (!group.keys.includes(body.key)) throw new Error("账号不属于该 SSO 号池条目");
    return [body.key];
  }
  return [...group.keys];
}

// ---------------------------------------------------------------------------
// SSO pool import (never converts to Build OAuth)
// ---------------------------------------------------------------------------
function importJobPayload(job) {
  return {
    id: job.id,
    channel: job.channel,
    total: job.total,
    done: job.done,
    finished: job.finished,
    error: job.error || "",
    items: job.items.map(({ index, line, hint, email, status, message, keys, channels }) => ({
      index, line, hint, email, status, message, keys: keys || [], channels: channels || [],
    })),
  };
}

async function createImportJob(client, entries, { channel = "web", concurrency = 1 } = {}) {
  if (!["web", "console", "both"].includes(channel)) throw new Error("channel 参数无效");
  if (entries.length > MAX_ACCOUNTS) throw new Error(`一次最多 ${MAX_ACCOUNTS} 个账号`);
  const job = {
    id: randomBytes(8).toString("hex"),
    channel,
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
      keys: [],
      channels: [],
    })),
    entries: entries.map((e, index) => ({ ...e, index })),
  };
  importJobs.set(job.id, job);
  if (importJobs.size > 20) {
    const old = [...importJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (importJobs.size > 20) importJobs.delete(old.shift().id);
  }
  const existing = {
    web: new Set(listAccounts(WEB_PROVIDER).map((a) => a.email.toLowerCase()).filter(Boolean)),
    console: new Set(listAccounts(CONSOLE_PROVIDER).map((a) => a.email.toLowerCase()).filter(Boolean)),
  };
  runImportJob(job, existing, Math.max(1, Math.min(3, Number(concurrency) || 1)), client).catch((err) => {
    job.finished = true;
    job.error = safeErrorMessage(err);
  });
  return job;
}

async function runImportJob(job, existing, concurrency, client) {
  const queue = job.entries.slice();
  const worker = async () => {
    for (;;) {
      const entry = queue.shift();
      if (!entry) return;
      const item = job.items[entry.index];
      const hintEmail = String(entry.hint || "").trim().toLowerCase();
      try {
        if (job.channel === "web" || job.channel === "console") {
          const provider = job.channel === "web" ? WEB_PROVIDER : CONSOLE_PROVIDER;
          const keySet = job.channel === "web" ? existing.web : existing.console;
          if (hintEmail && hintEmail.includes("@") && keySet.has(hintEmail)) {
            item.email = entry.hint;
            item.status = "skipped";
            item.message = `已在 SSO 号池 ${job.channel === "web" ? "Web" : "Console"} 通道中，跳过`;
            job.done++;
            continue;
          }
          const record = provider === WEB_PROVIDER
            ? await validateWebSso(entry.sso, { timeoutMs: 20000 })
            : await validateConsoleSso(entry.sso, { timeoutMs: 20000 });
          const email = String(record.email || entry.hint || "").trim().toLowerCase();
          if (email && keySet.has(email)) {
            item.email = email;
            item.status = "skipped";
            item.message = `该邮箱已在 SSO 号池 ${job.channel === "web" ? "Web" : "Console"} 通道中，跳过`;
            job.done++;
            continue;
          }
          const { key } = await upsertAccount(client, provider, {
            sso: entry.sso,
            email,
            userId: record.userId || "",
            tier: record.tier || "",
            cursorMerged: record.cursorMerged === true,
          });
          if (email) keySet.add(email);
          item.email = email || entry.hint || "";
          item.keys.push(key);
          item.channels.push(job.channel === "web" ? "Web" : "Console");
          item.status = "ok";
          item.message = `已加入 SSO 号池 ${job.channel === "web" ? "Web" : "Console"}（${key}）`;
        } else {
          // both: Web is required; linked Console accounts (cursorMerged=true) are added too.
          if (hintEmail && hintEmail.includes("@") && existing.web.has(hintEmail) && existing.console.has(hintEmail)) {
            item.email = entry.hint;
            item.status = "skipped";
            item.message = "Web 与 Console 均已在 SSO 号池中，跳过";
            job.done++;
            continue;
          }
          const record = await validateWebSso(entry.sso, { timeoutMs: 20000 });
          const email = String(record.email || entry.hint || "").trim().toLowerCase();
          const notes = [];
          if (email && existing.web.has(email)) {
            notes.push("Web 已存在跳过");
          } else {
            const { key } = await upsertAccount(client, WEB_PROVIDER, {
              sso: entry.sso,
              email,
              userId: record.userId || "",
              tier: record.tier || "",
              cursorMerged: record.cursorMerged === true,
            });
            if (email) existing.web.add(email);
            item.keys.push(key);
            item.channels.push("Web");
            notes.push(`已加入 Web（${key}）`);
          }
          if (record.cursorMerged === true) {
            if (email && existing.console.has(email)) {
              notes.push("Console 已存在跳过");
            } else {
              const { key } = await upsertAccount(client, CONSOLE_PROVIDER, {
                sso: entry.sso,
                email,
                userId: record.userId || "",
                cursorMerged: true,
              });
              if (email) existing.console.add(email);
              item.keys.push(key);
              item.channels.push("Console");
              notes.push(`已加入 Console（${key}）`);
            }
          } else {
            notes.push("未关联 Console，仅 Web");
          }
          item.email = email || entry.hint || "";
          item.status = item.keys.length ? "ok" : "skipped";
          item.message = notes.join("；");
        }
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
// SSO -> Build migration (existing SSO -> Grok Build OAuth -> `grok` provider)
// ---------------------------------------------------------------------------
// Resolve migration targets (aggregated ids, provider keys, or emails) into
// ONE migration entry per logical account identity. Web SSO is preferred
// (it also serves Console); a Console-only account uses its Console SSO.
function resolveMigrationEntries(targets) {
  const groups = ssoAccountsWithStatus();
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(targets) ? targets : []) {
    const value = String(raw || "").trim();
    if (!value) continue;
    let group = groups.find((g) => g.id === value) || groups.find((g) => g.keys.includes(value));
    if (!group && value.includes("@")) {
      group = groups.find((g) => String(g.email || "").trim().toLowerCase() === value.toLowerCase());
    }
    if (!group) {
      // Raw provider key (e.g. a stale key from an older UI/job) that no longer
      // exists in the pool: surface it as an error item instead of throwing.
      const provider = providerOfKey(value);
      if (!POOL_PROVIDERS.has(provider)) throw new Error(`只能迁移 SSO 号池账号，拒绝 key: ${value}`);
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({
        id: `missing:${value}`, ssoKey: value, ssoKeys: [value], provider,
        channel: provider === CONSOLE_PROVIDER ? "Console" : "Web",
        email: "", hint: "", sso: "", loadError: "SSO 账号不存在或已删除",
      });
      continue;
    }
    if (seen.has(group.id)) continue;
    seen.add(group.id);
    const web = group.channels.web;
    const consoleCh = group.channels.console;
    const preferred = web && web.hasSso ? web : consoleCh && consoleCh.hasSso ? consoleCh : web || consoleCh;
    if (!preferred) {
      out.push({ id: group.id, ssoKey: group.keys[0] || group.id, ssoKeys: group.keys, provider: group.providers[0] || WEB_PROVIDER, channel: "", email: group.email, hint: group.email, sso: "", loadError: "该 SSO 账号缺少 token" });
      continue;
    }
    const detail = getAccountDetail(preferred.key);
    const provider = detail?.provider || preferred.provider;
    out.push({
      id: group.id,
      ssoKey: preferred.key,
      ssoKeys: group.keys,
      provider,
      channel: group.channelLabels.join(" + "),
      email: group.email,
      hint: group.email,
      sso: detail?.sso || "",
      loadError: detail?.sso ? "" : "该 SSO 账号缺少 token",
    });
  }
  return out;
}

function migrationJobPayload(job) {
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
    items: job.items.map(({ index, id, ssoKey, ssoKeys, provider, channel, hint, email, node, status, message, userCode, confirmUrl, buildKey }) => ({
      index, id, ssoKey, ssoKeys: ssoKeys || [ssoKey], provider, channel, hint, email, node, status, message, userCode, confirmUrl, buildKey: buildKey || "",
    })),
  };
}

async function createMigrationJob(client, entries, { concurrency = 1, exitMode = "direct", pauseThreshold = 2 } = {}) {
  if (!entries.length) throw new Error("没有可迁移的 SSO 账号");
  if (entries.length > MAX_ACCOUNTS) throw new Error(`一次最多 ${MAX_ACCOUNTS} 个账号`);
  let clash = null;
  if (exitMode === "clash") {
    const cfg = loadClashConfig();
    if (!cfg) throw new Error("Clash 轮换未配置（缺少 grok-pool-clash.json）");
    const nodes = await testClashNodes(cfg).catch(() => listClashNodes(cfg));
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
      id: e.id || e.ssoKey,
      ssoKey: e.ssoKey,
      ssoKeys: Array.isArray(e.ssoKeys) && e.ssoKeys.length ? e.ssoKeys : [e.ssoKey],
      provider: e.provider,
      channel: e.channel,
      hint: e.hint || e.email || "",
      email: e.email || e.hint || "",
      node: clash ? "" : "直连",
      status: "pending",
      message: "",
      userCode: "",
      confirmUrl: "",
      buildKey: "",
    })),
    manual: new Map(),
    emailLocks: new Map(),
    entries: entries.map((e, index) => ({ ...e, index })),
    clash,
  };
  migrateJobs.set(job.id, job);
  if (migrateJobs.size > 20) {
    const old = [...migrateJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (migrateJobs.size > 20) migrateJobs.delete(old.shift().id);
  }
  const effectiveConcurrency = clash ? 1 : Math.max(1, Math.min(5, Number(concurrency) || 1));
  runMigrationJob(job, client, effectiveConcurrency).catch((err) => {
    job.finished = true;
    job.finishedAt = Date.now();
    job.error = safeErrorMessage(err);
  });
  return job;
}

async function markEntryMigrated(client, entry, { buildKey, buildEmail }) {
  const keys = Array.isArray(entry.ssoKeys) && entry.ssoKeys.length ? entry.ssoKeys : [entry.ssoKey];
  for (const key of keys) {
    const provider = providerOfKey(key);
    if (!POOL_PROVIDERS.has(provider)) continue;
    try {
      await markAccountMigrated(client, provider, key, { buildKey, buildEmail });
    } catch {}
  }
}

async function associateExistingBuild(client, entry, item, existing) {
  await markEntryMigrated(client, entry, { buildKey: existing.key, buildEmail: item.email || entry.email });
  item.buildKey = existing.key;
  item.status = "skipped";
  item.message = `已在 Build 号池（${existing.key}），跳过并关联`;
}

async function runMigrationJob(job, client, concurrency) {
  const queue = job.entries.slice();
  const worker = async () => {
    for (;;) {
      if (job.paused) return;
      const entry = queue.shift();
      if (!entry) return;
      const item = job.items[entry.index];
      if (entry.loadError) {
        item.status = "error";
        item.message = entry.loadError;
        job.done++;
        continue;
      }
      const emailKey = String(item.email || entry.email || entry.hint || "").trim().toLowerCase();
      let release = null;
      let prev = Promise.resolve();
      if (emailKey) {
        prev = job.emailLocks.get(emailKey) || Promise.resolve();
        const gate = new Promise((resolve) => { release = resolve; });
        job.emailLocks.set(emailKey, prev.then(() => gate));
        await prev;
      }
      try {
        // Skip accounts whose email already exists in Build 号池; record association.
        const existingBefore = findBuildByEmail(emailKey);
        if (existingBefore) {
          await associateExistingBuild(client, entry, item, existingBefore);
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
          const record = await convertSso(entry.hint || entry.email, entry.sso, { timeoutMs: 90000, proxy, timezone });
          const email = String(record.email || entry.email || entry.hint || "").trim();
          // Re-check before writing a Build account: never overwrite or duplicate existing Build email.
          const existingNow = findBuildByEmail(email);
          if (existingNow) {
            item.email = email;
            await associateExistingBuild(client, entry, item, existingNow);
          } else {
            const reg = await registerAccount(client, record);
            item.email = email;
            item.buildKey = reg.key;
            await markEntryMigrated(client, entry, { buildKey: reg.key, buildEmail: email });
            item.status = "ok";
            item.message = `已迁移到 Build（${reg.key}）`;
          }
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
              hint: entry.hint || entry.email || "",
              email: entry.email || entry.hint || "",
              ssoKey: entry.ssoKey,
              ssoKeys: Array.isArray(entry.ssoKeys) && entry.ssoKeys.length ? entry.ssoKeys : [entry.ssoKey],
              provider: entry.provider,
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
      } finally {
        if (release) release();
      }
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

async function finishManualMigration(client, job, index) {
  const item = job.items[index];
  const manual = job.manual?.get(index);
  if (!item || !manual) throw new Error("该账号没有待确认的浏览器授权");
  if (item.status === "ok") return;
  const record = await finishManual(manual.deviceCode, {
    proxy: manual.proxy || "",
    timeoutMs: 25000,
    hint: manual.hint || manual.email,
  });
  const email = String(record.email || manual.email || manual.hint || "").trim();
  const existing = findBuildByEmail(email);
  if (existing) {
    item.email = email;
    item.buildKey = existing.key;
    item.status = "skipped";
    item.message = `已在 Build 号池（${existing.key}），跳过并关联`;
    await markEntryMigrated(client, { ssoKey: manual.ssoKey, ssoKeys: manual.ssoKeys }, { buildKey: existing.key, buildEmail: email });
  } else {
    const reg = await registerAccount(client, record);
    item.email = email;
    item.buildKey = reg.key;
    item.status = "ok";
    item.message = `已确认并迁移到 Build（${reg.key}）`;
    await markEntryMigrated(client, { ssoKey: manual.ssoKey, ssoKeys: manual.ssoKeys }, { buildKey: reg.key, buildEmail: email });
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
      const html = readPageFile("app.html").replaceAll("__GB_SESSION__", cap);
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

    // ---- SSO 号池 API ----
    if (req.method === "GET" && path === "/api/sso/accounts") {
      json(res, 200, { accounts: ssoAccountsWithStatus() });
      return;
    }
    if (req.method === "POST" && path === "/api/sso/import") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const channel = ["web", "console", "both"].includes(body.channel) ? body.channel : "web";
        const entries = parseImportText(body.text);
        if (!entries.length) {
          json(res, 400, { error: "没有找到有效的 SSO 行（格式：账号|密码|sso）" });
          return;
        }
        const job = await createImportJob(client, entries, { channel, concurrency: body.concurrency });
        json(res, 200, { jobId: job.id, total: job.total });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "GET" && path === "/api/sso/import/job") {
      const job = importJobs.get(url.searchParams.get("id") || "");
      if (!job) {
        json(res, 404, { error: "job not found" });
        return;
      }
      json(res, 200, importJobPayload(job));
      return;
    }
    if (req.method === "POST" && path === "/api/sso/delete") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (body.provider && !POOL_PROVIDERS.has(String(body.provider))) throw new Error("provider 参数无效");
        const group = findSsoGroup(body);
        if (!group) throw new Error("SSO 账号不存在或已删除");
        const keys = targetKeysFor(group, body);
        for (const key of keys) await removeAccount(client, providerOfKey(key), key);
        json(res, 200, { ok: true, deleted: keys, accounts: ssoAccountsWithStatus() });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "POST" && path === "/api/sso/toggle") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (body.provider && !POOL_PROVIDERS.has(String(body.provider))) throw new Error("provider 参数无效");
        const group = findSsoGroup(body);
        if (!group) throw new Error("SSO 账号不存在或已删除");
        const keys = targetKeysFor(group, body);
        for (const key of keys) await setAccountDisabled(client, providerOfKey(key), key, body.disabled === true);
        json(res, 200, { ok: true, toggled: keys, accounts: ssoAccountsWithStatus() });
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "POST" && path === "/api/sso/migrate") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        let targets = [];
        if (Array.isArray(body.ids)) targets = body.ids.map(String);
        else if (Array.isArray(body.keys)) targets = body.keys.map(String);
        else if (body.id) targets = [String(body.id)];
        else if (body.key) targets = [String(body.key)];
        if (body.allUnmigrated === true) {
          targets = ssoAccountsWithStatus().filter((a) => !a.migrated).map((a) => a.id);
          if (!targets.length) {
            json(res, 400, { error: "没有未迁移的 SSO 账号" });
            return;
          }
        }
        if (!targets.length) {
          json(res, 400, { error: "请选择要迁移的 SSO 账号" });
          return;
        }
        const entries = resolveMigrationEntries(targets);
        const job = await createMigrationJob(client, entries, {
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
    if (req.method === "POST" && path === "/api/sso/migrate/resume") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const old = migrateJobs.get(body.id || "");
        if (!old) {
          json(res, 404, { error: "job not found" });
          return;
        }
        const remaining = old.entries
          .filter((e) => ["paused", "pending", "browser_verification"].includes(old.items[e.index]?.status))
          .map((e) => ({ ...e }));
        if (!remaining.length) {
          json(res, 400, { error: "没有剩余账号" });
          return;
        }
        const job = await createMigrationJob(client, remaining, {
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
    if (req.method === "POST" && path === "/api/sso/migrate/finish-manual") {
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const job = migrateJobs.get(body.id || "");
        if (!job) {
          json(res, 404, { error: "job not found" });
          return;
        }
        await finishManualMigration(client, job, Number(body.index));
        json(res, 200, migrationJobPayload(job));
      } catch (err) {
        json(res, 400, { error: safeErrorMessage(err) });
      }
      return;
    }
    if (req.method === "GET" && path === "/api/sso/migrate/job") {
      const job = migrateJobs.get(url.searchParams.get("id") || "");
      if (!job) {
        json(res, 404, { error: "job not found" });
        return;
      }
      json(res, 200, migrationJobPayload(job));
      return;
    }

    // ---- Build 号池 API (read-only list + config) ----
    if (req.method === "GET" && (path === "/api/build/accounts" || path === "/api/accounts")) {
      json(res, 200, { accounts: buildAccountsWithStatus() });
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
