// Loopback page service for the "Grok 号池" page.
// Serves the sandboxed UI and its authenticated API with TWO pools:
//   - SSO 号池: grok-web + grok-console SSO accounts (import/delete/toggle)
//   - Build 号池: existing grok / grok#... accounts (read-only list)
// Migration converts selected SSO-pool accounts into the existing Build
// provider through the original Xvfb Chromium / Clash / manual-confirm flow,
// keeping the SSO accounts intact and recording migratedKey/email/time.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  normalizeEmail,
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
const JOB_STATE_FILE = "grok-pool-jobs.json";
const JOB_INTERRUPTED = "插件服务重启，活动任务已中断；请从当前 SSO 号池账号重新发起任务";

function jobsFile() {
  return join(configRoot(), "magpie", JOB_STATE_FILE);
}

function persistActiveJobs() {
  const active = [
    ...[...importJobs.values()].filter((job) => !job.finished).map((job) => ({ type: "import", job: importJobPayload(job) })),
    ...[...migrateJobs.values()].filter((job) => !job.finished).map((job) => ({ type: "migrate", job: migrationJobPayload(job) })),
  ];
  const file = jobsFile();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ version: 1, jobs: active }) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

function restoreInterruptedJobs() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(jobsFile(), "utf8"));
  } catch {
    return;
  }
  if (!Array.isArray(parsed?.jobs)) return;
  for (const saved of parsed.jobs) {
    const job = saved?.job;
    if (!job || !job.id || job.finished) continue;
    job.finished = true;
    job.interrupted = true;
    job.error = JOB_INTERRUPTED;
    job.entries = [];
    job.manual = new Map();
    if (saved.type === "import") importJobs.set(job.id, job);
    else if (saved.type === "migrate") migrateJobs.set(job.id, job);
  }
  // The restored records are terminal error records; do not restore them on
  // every subsequent host start. The page can still fetch this run's record.
  persistActiveJobs();
}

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
  const want = normalizeEmail(email);
  if (!want) return null;
  return buildAccountsWithStatus().find((b) => normalizeEmail(b.email) === want) || null;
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
  persistActiveJobs();
  runImportJob(job, existing, Math.max(1, Math.min(3, Number(concurrency) || 1)), client).catch((err) => {
    job.finished = true;
    job.error = safeErrorMessage(err);
    persistActiveJobs();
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
          const result = await upsertAccount(client, provider, {
            sso: entry.sso,
            email,
            userId: record.userId || "",
            tier: record.tier || "",
            cursorMerged: record.cursorMerged === true,
          });
          const key = result.key;
          if (email) keySet.add(email);
          item.email = email || entry.hint || "";
          item.keys.push(key);
          item.channels.push(job.channel === "web" ? "Web" : "Console");
          item.status = result.existing ? "skipped" : "ok";
          item.message = result.existing
            ? `该邮箱已在 SSO 号池，跳过（${key}）`
            : `已加入 SSO 号池 ${job.channel === "web" ? "Web" : "Console"}（${key}）`;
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
    persistActiveJobs();
  }
}

// ---------------------------------------------------------------------------
// SSO -> Build migration (existing SSO -> Grok Build OAuth -> `grok` provider)
// ---------------------------------------------------------------------------
export function migrationCandidatesForGroup(group) {
  const web = group?.channels?.web;
  const consoleCh = group?.channels?.console;
  const channelKeys = [web, consoleCh].filter(Boolean).sort((a, b) => {
    const disabled = Number(a.disabled) - Number(b.disabled);
    if (disabled) return disabled;
    return a.label === "Web" ? -1 : 1;
  });
  return channelKeys.map((ch) => {
    const detail = getAccountDetail(ch.key);
    return { key: ch.key, provider: ch.provider, sso: detail?.sso || "", disabled: ch.disabled };
  }).filter((c) => c.sso);
}

export function migrationCanFallback(error, index, candidates) {
  return (error?.code === "unauthorized" || error?.status === 401) && index + 1 < (candidates?.length || 0);
}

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
    // Prefer enabled Web, then enabled Console; keep disabled/stale channels
    // as fallback candidates so a merged identity can still migrate through
    // its usable channel.
    const candidates = migrationCandidatesForGroup(group);
    const preferred = candidates[0];
    if (!preferred) {
      out.push({ id: group.id, ssoKey: group.keys[0] || group.id, ssoKeys: group.keys, provider: group.providers[0] || WEB_PROVIDER, channel: group.channelLabels.join(" + "), ssoCandidates: [], email: group.email, hint: group.email, sso: "", loadError: "该 SSO 账号缺少 token" });
      continue;
    }
    out.push({
      id: group.id,
      ssoKey: preferred.key,
      ssoKeys: group.keys,
      ssoCandidates: candidates,
      provider: preferred.provider,
      channel: group.channelLabels.join(" + "),
      email: group.email,
      hint: group.email,
      sso: preferred.sso,
      loadError: "",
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
      ssoCandidates: e.ssoCandidates || [],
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
  persistActiveJobs();
  if (migrateJobs.size > 20) {
    const old = [...migrateJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (migrateJobs.size > 20) migrateJobs.delete(old.shift().id);
  }
  const effectiveConcurrency = clash ? 1 : Math.max(1, Math.min(5, Number(concurrency) || 1));
  runMigrationJob(job, client, effectiveConcurrency).catch((err) => {
    job.finished = true;
    job.finishedAt = Date.now();
    job.error = safeErrorMessage(err);
    persistActiveJobs();
  });
  return job;
}

async function markEntryMigrated(client, entry, { buildKey, buildEmail }) {
  const keys = Array.isArray(entry.ssoKeys) && entry.ssoKeys.length ? entry.ssoKeys : [entry.ssoKey];
  const failures = [];
  for (const key of keys) {
    const provider = providerOfKey(key);
    if (!POOL_PROVIDERS.has(provider)) continue;
    try {
      const saved = await markAccountMigrated(client, provider, key, { buildKey, buildEmail });
      if (!saved) failures.push(key);
    } catch (err) {
      failures.push(`${key}: ${safeErrorMessage(err)}`);
    }
  }
  if (failures.length) {
    throw new Error(`Build 凭据已生成，但 SSO 迁移关联写入失败（${failures.join("；")}）；请重试该账号以完成关联`);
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
          try {
            await associateExistingBuild(client, entry, item, existingBefore);
          } catch (err) {
            item.status = "error";
            item.message = safeErrorMessage(err);
          }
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
          const candidates = Array.isArray(entry.ssoCandidates) && entry.ssoCandidates.length
            ? entry.ssoCandidates
            : [{ sso: entry.sso, provider: entry.provider, key: entry.ssoKey }];
          let record = null;
          let lastError = null;
          for (let ci = 0; ci < candidates.length; ci++) {
            const candidate = candidates[ci];
            try {
              record = await convertSso(entry.hint || entry.email, candidate.sso, { timeoutMs: 90000, proxy, timezone });
              item.channel = candidate.provider === CONSOLE_PROVIDER ? "Console" : "Web";
              break;
            } catch (err) {
              lastError = err;
              // A stale/expired Web SSO can fall back to a live Console SSO on
              // the same identity; manual browser verification stays manual.
              if (migrationCanFallback(err, ci, candidates)) {
                item.message = "Web SSO 失败，正在尝试 Console SSO 回退";
                continue;
              }
              throw err;
            }
          }
          if (!record) throw lastError || new Error("SSO conversion produced no Build record");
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
            if (reg.existing) {
              await associateExistingBuild(client, entry, item, { key: reg.key });
            } else {
              await markEntryMigrated(client, entry, { buildKey: reg.key, buildEmail: email });
              item.status = "ok";
              item.message = `已迁移到 Build（${reg.key}）`;
            }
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
    persistActiveJobs();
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
    if (reg.existing) {
      await associateExistingBuild(client, { ssoKey: manual.ssoKey, ssoKeys: manual.ssoKeys }, item, { key: reg.key });
    } else {
      item.status = "ok";
      item.message = `已确认并迁移到 Build（${reg.key}）`;
      await markEntryMigrated(client, { ssoKey: manual.ssoKey, ssoKeys: manual.ssoKeys }, { buildKey: reg.key, buildEmail: email });
    }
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
        if (old.interrupted) {
          json(res, 409, { error: JOB_INTERRUPTED });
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
        if (job.interrupted) {
          json(res, 409, { error: JOB_INTERRUPTED });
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
  restoreInterruptedJobs();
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
