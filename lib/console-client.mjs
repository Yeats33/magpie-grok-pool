// Grok Console SSO client (console.x.ai Responses API with DPoP + x-apikey).
// Cloudflare in front of console.x.ai blocks non-browser TLS fingerprints even
// with a valid cf_clearance cookie, so requests run inside a real Chromium
// page via lib/console-helper.mjs. DPoP proofs are signed here and passed to
// the browser page fetch. Mirrors chenyme/grok2api console provider.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { PoolError, hashSso, sanitizeUpstreamMessage } from "./common.mjs";
import { CONSOLE_CHAT_CATALOG, resolveModel } from "./catalog.mjs";
import { fetchWebSession } from "./web-client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "console-helper.mjs");
const CONSOLE_ORIGIN = "https://console.x.ai";
const CONSOLE_BASE = "https://console.x.ai/v1";
const CONSOLE_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";
const CONSOLE_API_KEY_HEADER = "x-apikey";
const CONSOLE_API_KEY_NAME = "xAI Chat Playground";
const MAX_BODY = 48 << 20;
const DPoP_SKEW_MS = 20 * 1000;

// ---------------------------------------------------------------------------
// Browser helper process (JSON lines over stdin/stdout)
// ---------------------------------------------------------------------------
let helper = null;
let helperNextId = 1;
const helperPending = new Map(); // id -> {resolve,reject}
const helperStreams = new Map(); // id -> {onHead,onChunk,onEnd,onError}
let helperStderr = "";

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function startHelper() {
  if (helper && helper.exitCode === null && !helper.killed) return helper;
  const xvfb = process.platform === "linux" && existsSync("/usr/bin/xvfb-run");
  const runtime = process.execPath;
  const env = { ...process.env };
  if (!xvfb) env.GROK_CONSOLE_HEADLESS = "1";
  let child;
  if (xvfb) {
    child = spawn("xvfb-run", ["-a", "-s", "-screen 0 1366x900x24", runtime, HELPER], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
  } else {
    child = spawn(runtime, [HELPER], { stdio: ["pipe", "pipe", "pipe"], env });
  }
  helperStderr = "";
  let outBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    outBuf += chunk;
    for (;;) {
      const at = outBuf.indexOf("\n");
      if (at < 0) break;
      const line = outBuf.slice(0, at).trim();
      outBuf = outBuf.slice(at + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      routeHelperMessage(msg);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    helperStderr = (helperStderr + d).slice(-8192);
  });
  child.on("exit", (code, signal) => {
    if (helper === child) helper = null;
    const err = new PoolError(`Console 浏览器辅助进程已退出 (${signal || code}): ${sanitizeUpstreamMessage(helperStderr.split("\n").filter(Boolean).slice(-1)[0] || "")}`, "browser", 502);
    for (const [, p] of helperPending) p.reject(err);
    helperPending.clear();
    for (const [, st] of helperStreams) {
      try { st.onError?.(err.message); } catch {}
    }
    helperStreams.clear();
  });
  child.on("error", (err) => {
    if (helper === child) helper = null;
    const e = new PoolError(`无法启动 Console 浏览器辅助进程: ${err?.message || err}`, "browser", 502);
    for (const [, p] of helperPending) p.reject(e);
    helperPending.clear();
    for (const [, st] of helperStreams) {
      try { st.onError?.(e.message); } catch {}
    }
    helperStreams.clear();
  });
  helper = child;
  return child;
}

function routeHelperMessage(msg) {
  if (msg && typeof msg === "object" && "event" in msg) {
    const st = helperStreams.get(msg.id);
    if (!st) return;
    if (msg.event === "head") st.onHead?.({ status: Number(msg.status) || 502, headers: msg.headers || {}, url: msg.url || "" });
    else if (msg.event === "chunk") st.onChunk?.(String(msg.data || ""));
    else if (msg.event === "end") {
      helperStreams.delete(msg.id);
      st.onEnd?.();
    } else if (msg.event === "error") {
      helperStreams.delete(msg.id);
      st.onError?.(msg.message || "console request failed");
    }
    return;
  }
  const p = helperPending.get(msg.id);
  if (!p) return;
  helperPending.delete(msg.id);
  if (msg.ok) p.resolve(msg.result);
  else p.reject(new PoolError(msg.error || "Console browser command failed", "browser", 502));
}

function helperCommand(cmd, timeoutMs = 60000) {
  const child = startHelper();
  const id = helperNextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      helperPending.delete(id);
      reject(new PoolError("Console 浏览器辅助进程响应超时", "timeout", 504));
    }, timeoutMs);
    helperPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      child.stdin.write(JSON.stringify({ id, ...cmd }) + "\n");
    } catch (err) {
      clearTimeout(timer);
      helperPending.delete(id);
      reject(new PoolError(`Console 浏览器辅助进程写入失败: ${err?.message || err}`, "browser", 502));
    }
  });
}

function helperStreamCommand(cmd) {
  const child = startHelper();
  const id = helperNextId++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      helperStreams.delete(id);
      try { reject(new PoolError("Console 浏览器流请求超时", "timeout", 504)); } catch {}
    }, 180000);
    helperStreams.set(id, {
      onHead: (head) => {
        // head arrives synchronously-ish; request() resolves to stream handle
        resolve({ head, id });
      },
      onChunk: () => {},
      onEnd: () => { cleanup(); },
      onError: (message) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new PoolError(message || "Console 浏览器流请求失败", "browser", 502));
        }
      },
    });
    try {
      child.stdin.write(JSON.stringify({ id, ...cmd, stream: true, rid: id }) + "\n");
    } catch (err) {
      cleanup();
      helperStreams.delete(id);
      reject(new PoolError(`Console 浏览器辅助进程写入失败: ${err?.message || err}`, "browser", 502));
    }
  });
}

// ---------------------------------------------------------------------------
// DPoP token + Console API key
// ---------------------------------------------------------------------------
const accountStates = new Map(); // ssoHash -> state

function newDpopKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicJwk = { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
  const thumbprint = b64u(createHash("sha256").update(JSON.stringify(publicJwk)).digest());
  return { privateKey, publicJwk, thumbprint };
}

function dpopProof(key, { method, url, accessToken, iat }) {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk };
  const payload = {
    jti: randomUUID(),
    htm: String(method || "POST").toUpperCase(),
    htu: url,
    iat,
    ...(accessToken ? { ath: b64u(createHash("sha256").update(accessToken).digest()) } : {}),
  };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = cryptoSign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64u(sig)}`;
}

function parseJwtClaims(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function stateFor(sso, options = {}) {
  const hash = hashSso(sso);
  let st = accountStates.get(hash);
  if (!st) {
    st = {
      hash,
      sso,
      accountKey: `console-${hash.slice(0, 12)}`,
      opened: false,
      openPromise: null,
      tokenPromise: null,
      accessToken: "",
      tokenExpiresAt: 0,
      skewMs: 0,
      key: null,
      apiKeyId: "",
      apiKeyPromise: null,
      pageUrl: "",
      proxy: options.proxy || "",
    };
    accountStates.set(hash, st);
  }
  if (options.proxy && options.proxy !== st.proxy) st.proxy = options.proxy;
  return st;
}

async function ensurePage(st) {
  if (st.opened) return;
  if (!st.openPromise) {
    st.openPromise = (async () => {
      const result = await helperCommand({ op: "open", accountKey: st.accountKey, sso: st.sso, proxy: st.proxy }, 70000);
      st.pageUrl = String(result?.url || "");
      st.opened = true;
    })().finally(() => { st.openPromise = null; });
  }
  await st.openPromise;
}

async function browserRequest(st, { method = "GET", url, headers = {}, bodyText, bodyB64, timeoutMs = 45000 }) {
  const request = () => helperCommand({
    op: "request",
    accountKey: st.accountKey,
    method,
    url,
    headers,
    ...(bodyB64 !== undefined ? { bodyB64 } : {}),
    ...(bodyText !== undefined ? { bodyText } : {}),
  }, timeoutMs);
  await ensurePage(st);
  try {
    const result = await request();
    if (result?.error) throw new PoolError(`Console 浏览器请求失败: ${result.error}`, "browser", 502);
    return result;
  } catch (err) {
    // The helper may have evicted this context (or restarted after Chromium
    // crashed) while the client-side state still said opened. Re-open once so
    // the next request does not require a plugin-host restart.
    if (/account page is not open|browser command failed|helper process|辅助进程/i.test(String(err?.message || err))) {
      st.opened = false;
      await ensurePage(st);
      const result = await request();
      if (result?.error) throw new PoolError(`Console 浏览器请求失败: ${result.error}`, "browser", 502);
      return result;
    }
    throw err;
  }
}

async function mintDpopToken(st) {
  if (st.accessToken && st.tokenExpiresAt > Date.now() + DPoP_SKEW_MS) return st.accessToken;
  if (st.tokenPromise) return st.tokenPromise;
  st.tokenPromise = (async () => {
    const key = newDpopKey();
    const res = await browserRequest(st, {
      method: "POST",
      url: `${CONSOLE_BASE}/dpop/token`,
      headers: { "Content-Type": "application/json", Accept: "*/*" },
      bodyText: JSON.stringify({ jwk: key.publicJwk }),
    });
    let body = {};
    try { body = JSON.parse(res.text || "{}"); } catch {}
    if (res.status === 401 || res.status === 403) {
      const msg = `Console DPoP token 接口返回 ${res.status}`;
      throw new PoolError(res.status === 401 ? "Grok Console SSO 已失效或未被接受" : msg, res.status === 401 ? "unauthorized" : "browser", res.status);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new PoolError(`Console DPoP token 接口返回 HTTP ${res.status}`, "upstream", 502);
    }
    const access = String(body.access_token || "");
    const type = String(body.token_type || "");
    const expiresIn = Number(body.expires_in || 0);
    if (!access || type.toLowerCase() !== "dpop") throw new PoolError("Console DPoP token 响应无效", "upstream", 502);
    if (!(expiresIn > 0) || expiresIn > 3600) throw new PoolError("Console DPoP token 有效期无效", "upstream", 502);
    const claims = parseJwtClaims(access);
    if (!claims || !claims.exp || !claims.cnf?.jkt) throw new PoolError("Console DPoP token claims 无效", "upstream", 502);
    if (claims.cnf.jkt !== key.thumbprint) throw new PoolError("Console DPoP token 与本地密钥不匹配", "upstream", 502);
    let skewMs = 0;
    const dateHeader = res.headers?.date;
    if (dateHeader) {
      const server = Date.parse(dateHeader);
      if (Number.isFinite(server)) skewMs = server - Date.now();
    }
    const localNow = Date.now() + skewMs;
    const jwtTtl = Number(claims.exp) * 1000 - localNow;
    const ttl = Math.min(expiresIn * 1000, jwtTtl);
    const expiresAt = Date.now() + Math.max(0, ttl);
    if (expiresAt <= Date.now() + DPoP_SKEW_MS) throw new PoolError("Console DPoP token 已过期或即将过期", "unauthorized", 401);
    st.key = key;
    st.accessToken = access;
    st.tokenExpiresAt = expiresAt;
    st.skewMs = skewMs;
    return access;
  })().finally(() => { st.tokenPromise = null; });
  return st.tokenPromise;
}

function parseConsoleHome(text) {
  const clean = String(text || "").replace(/\\/g, "");
  let apiKeyId = "";
  const re = /"apiKeyId"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g;
  let m;
  const matches = [];
  while ((m = re.exec(clean))) matches.push(m);
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].index : Math.min(clean.length, match.index + 4096);
    const span = clean.slice(match.index + match[0].length, Math.min(end, match.index + match[0].length + 4096));
    if (/"disabled"\s*:\s*true/.test(span)) continue;
    apiKeyId = match[1].toLowerCase();
    break;
  }
  let teamId = "";
  const tm = clean.match(/"teamId"\s*:\s*"([0-9a-fA-F-]{36})"/);
  if (tm) teamId = tm[1].toLowerCase();
  return { apiKeyId, teamId };
}

function teamIdFromUrl(url) {
  const m = String(url || "").match(/\/team\/([0-9a-fA-F-]{36})/);
  return m ? m[1].toLowerCase() : "";
}

function createApiKeyBody(teamId) {
  // connect-es envelope: flag byte 0 + big-endian length + CreateApiKeyRequest
  // fields: name=1, team_id=2, acls=3 (endpoint:* and model:*)
  const bytesField = (field, str) => {
    const b = Buffer.from(str, "utf8");
    const len = [];
    let n = b.length;
    do { len.unshift(n & 0x7f); n >>= 7; } while (n > 0);
    return Buffer.concat([Buffer.from([(field << 3) | 2, ...len]), b]);
  };
  const payload = Buffer.concat([
    bytesField(1, CONSOLE_API_KEY_NAME),
    bytesField(2, teamId),
    bytesField(3, "api-key:endpoint:*"),
    bytesField(3, "api-key:model:*"),
  ]);
  const env = Buffer.alloc(5 + payload.length);
  env[0] = 0;
  env.writeUInt32BE(payload.length, 1);
  payload.copy(env, 5);
  return env;
}

async function readConsoleHome(st, accessToken) {
  const res = await browserRequest(st, {
    method: "GET",
    url: `${CONSOLE_ORIGIN}/`,
    headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  });
  if (res.status === 401) throw new PoolError("Grok Console SSO 已失效（首页返回 401）", "unauthorized", 401);
  if (res.status === 403) throw new PoolError("Grok Console 首页被 Cloudflare 拒绝（403）", "browser", 403);
  if (res.status < 200 || res.status >= 300) throw new PoolError(`Grok Console 首页返回 HTTP ${res.status}`, "upstream", 502);
  const parsed = parseConsoleHome(res.text);
  const teamId = teamIdFromUrl(res.url) || parsed.teamId || teamIdFromUrl(st.pageUrl);
  return { apiKeyId: parsed.apiKeyId, teamId };
}

async function resolveConsoleApiKey(st, auth, saveAuth, { provision = true } = {}) {
  const stored = String(auth?.metadata?.apiKeyId || "").trim();
  if (stored) {
    st.apiKeyId = stored;
    return stored;
  }
  if (st.apiKeyId) return st.apiKeyId;
  if (!provision) {
    throw new PoolError(
      "Grok Console 账号没有已缓存的 API Key；只读 x_search 拒绝自动创建 API Key",
      "api_key_missing",
      409,
    );
  }
  if (st.apiKeyPromise) return st.apiKeyPromise;
  st.apiKeyPromise = (async () => {
    const access = await mintDpopToken(st);
    const home = await readConsoleHome(st, access);
    let apiKeyId = home.apiKeyId;
    if (!apiKeyId) {
      if (!home.teamId) throw new PoolError("Grok Console 账号没有团队（teamId），无法开通 Console API Key", "unlinked", 403);
      const endpoint = `${CONSOLE_ORIGIN}/auth_mgmt.AuthManagement/CreateApiKey`;
      const body = createApiKeyBody(home.teamId);
      const iat = Math.floor((Date.now() + st.skewMs) / 1000);
      const proof = dpopProof(st.key, { method: "POST", url: endpoint, accessToken: access, iat });
      const res = await browserRequest(st, {
        method: "POST",
        url: endpoint,
        headers: {
          "Content-Type": "application/connect+proto",
          Accept: "*/*",
          Referer: `${CONSOLE_ORIGIN}/team/${home.teamId}/chat`,
          "x-cluster": "https://us-east-1.api.x.ai",
          Authorization: `DPoP ${access}`,
          DPoP: proof,
        },
        bodyB64: body.toString("base64"),
      });
      if (res.status === 401) throw new PoolError("Grok Console SSO 已失效（CreateApiKey 返回 401）", "unauthorized", 401);
      if (res.status < 200 || res.status >= 300) {
        throw new PoolError(`Grok Console CreateApiKey 返回 HTTP ${res.status}`, "upstream", 502);
      }
      const confirmed = await readConsoleHome(st, access);
      apiKeyId = confirmed.apiKeyId;
      if (!apiKeyId) throw new PoolError("Grok Console 创建 API Key 后未能从首页读取 apiKeyId", "upstream", 502);
    }
    st.apiKeyId = apiKeyId;
    if (st.pageUrl && home.teamId) {
      // not required, but helps Referer; keep page URL from open
    }
    if (saveAuth) await saveAuth({ apiKeyId, teamId: home.teamId || "" });
    return apiKeyId;
  })().finally(() => { st.apiKeyPromise = null; });
  return st.apiKeyPromise;
}

// ---------------------------------------------------------------------------
// Request body normalization (mirrors grok2api console/normalize.go subset)
// ---------------------------------------------------------------------------
const EFFORT_MAP = { none: "none", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
function normalizeEffort(v) {
  return EFFORT_MAP[String(v || "").trim().toLowerCase()] || "";
}

function normalizeToolList(tools, spec) {
  if (!Array.isArray(tools)) return [];
  const hasClientViewImage = tools.some((t) => t && String(t.type || "").toLowerCase() === "function" && String(t.name || "").toLowerCase() === "view_image");
  const out = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== "object") continue;
    const type = String(raw.type || "").trim().toLowerCase();
    if (type === "web_search" || type === "web_search_preview" || type === "web_search_preview_2025_03_11" || type === "web_search_2025_08_26") {
      if (spec.noSearchTools) continue;
      const clean = { type: "web_search", enable_image_understanding: !hasClientViewImage };
      if (typeof raw.enable_image_understanding === "boolean" && !hasClientViewImage) clean.enable_image_understanding = raw.enable_image_understanding;
      if (typeof raw.enable_image_search === "boolean") clean.enable_image_search = raw.enable_image_search;
      if (raw.filters && typeof raw.filters === "object" && !Array.isArray(raw.filters)) {
        const allowedDomains = Array.isArray(raw.filters.allowed_domains)
          ? raw.filters.allowed_domains
            .filter((domain) => typeof domain === "string" && domain.trim())
            .map((domain) => domain.trim().toLowerCase())
            .slice(0, 100)
          : [];
        if (allowedDomains.length) clean.filters = { allowed_domains: [...new Set(allowedDomains)] };
      }
      out.push(clean);
    } else if (type === "x_search") {
      if (spec.noSearchTools) continue;
      const clean = { type: "x_search", enable_video_understanding: true };
      if (typeof raw.enable_video_understanding === "boolean") clean.enable_video_understanding = raw.enable_video_understanding;
      for (const field of ["from_date", "to_date"]) {
        if (typeof raw[field] === "string" && /^\d{4}-\d{2}-\d{2}(?:T[^\s]+)?$/.test(raw[field])) {
          clean[field] = raw[field];
        }
      }
      if (Number.isSafeInteger(raw.max_search_results) &&
          raw.max_search_results >= 1 && raw.max_search_results <= 50) {
        clean.max_search_results = raw.max_search_results;
      }
      for (const field of ["allowed_x_handles", "excluded_x_handles"]) {
        if (!Array.isArray(raw[field])) continue;
        const handles = raw[field]
          .filter((handle) => typeof handle === "string" && /^[A-Za-z0-9_]{1,15}$/.test(handle))
          .slice(0, 100);
        if (handles.length) clean[field] = handles;
      }
      out.push(clean);
    } else if (type === "function") {
      const name = String(raw.name || raw.function?.name || "").trim();
      if (!name) continue;
      const clean = { type: "function", name };
      for (const f of ["description", "parameters", "strict"]) {
        if (f in raw) clean[f] = raw[f];
        else if (f in (raw.function || {})) clean[f] = raw.function[f];
      }
      out.push(clean);
    } else if (["mcp", "shell", "image_generation", "collections_search", "file_search", "code_execution", "code_interpreter"].includes(type)) {
      out.push(raw);
    }
  }
  return out;
}

export function normalizeConsoleRequestBody(raw, spec) {
  let payload;
  if (typeof raw === "string") {
    try { payload = JSON.parse(raw); } catch { throw new PoolError("Console Responses 请求 JSON 无效", "invalid_request", 400); }
  } else if (raw && typeof raw === "object") {
    payload = JSON.parse(JSON.stringify(raw));
  } else {
    throw new PoolError("Console Responses 请求体必须是 JSON 对象", "invalid_request", 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PoolError("Console Responses 请求体必须是 JSON 对象", "invalid_request", 400);
  }
  payload.model = spec.id;
  payload.store = false;
  for (const f of ["metadata", "previous_response_id", "service_tier", "prompt_cache_key", "background", "conversation"]) delete payload[f];
  // response_format -> text.format
  if ("response_format" in payload) {
    const fmt = payload.response_format;
    delete payload.response_format;
    if (fmt && typeof fmt === "object") {
      let flat = fmt;
      if (fmt.type === "json_schema" && fmt.json_schema && typeof fmt.json_schema === "object") {
        flat = { type: "json_schema", ...fmt.json_schema };
      }
      const text = payload.text && typeof payload.text === "object" ? payload.text : {};
      if (!("format" in text)) text.format = flat;
      payload.text = text;
    }
  }
  // patch input content types
  if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "reasoning") {
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part && typeof part === "object" && !("type" in part) && "text" in part) part.type = "reasoning_text";
          }
        }
        continue;
      }
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" || part.type === "output_text") part.type = "input_text";
        else if (part.type === "image_url") {
          if (part.image_url && typeof part.image_url === "object" && part.image_url.url) {
            part.type = "input_image";
            part.image_url = part.image_url.url;
          }
        }
      }
    }
  }
  if (!("max_output_tokens" in payload) && spec.maxOutputTokens > 0) payload.max_output_tokens = spec.maxOutputTokens;
  // reasoning
  if (!spec.reasoning) {
    delete payload.reasoning;
  } else {
    let reasoning = payload.reasoning && typeof payload.reasoning === "object" ? payload.reasoning : null;
    const efforts = spec.efforts || [];
    if (efforts.length) {
      if (!reasoning) reasoning = {};
      let effort = normalizeEffort(reasoning.effort);
      if (!effort) effort = spec.defaultEffort || "";
      if (effort) reasoning.effort = effort;
      else delete reasoning.effort;
    } else if (reasoning) {
      delete reasoning.effort;
    }
    if (reasoning && Object.keys(reasoning).length) payload.reasoning = reasoning;
    else delete payload.reasoning;
  }
  const inc = Array.isArray(payload.include) ? payload.include.filter((x) => typeof x === "string" && x.trim()) : [];
  if (!inc.includes("reasoning.encrypted_content")) inc.push("reasoning.encrypted_content");
  payload.include = [...new Set(inc)];
  // tools
  if ("tools" in payload) {
    const tools = normalizeToolList(payload.tools, spec);
    if (tools.length) payload.tools = tools;
    else {
      delete payload.tools;
      delete payload.tool_choice;
    }
  }
  if ("tool_choice" in payload) {
    if (!Array.isArray(payload.tools) || !payload.tools.length) {
      delete payload.tool_choice;
    } else if (typeof payload.tool_choice === "string") {
      const v = payload.tool_choice.toLowerCase();
      payload.tool_choice = v === "none" || v === "auto" || v === "required" ? v : "auto";
    } else if (payload.tool_choice && typeof payload.tool_choice === "object") {
      const tc = payload.tool_choice;
      const name = tc.name || tc.function?.name;
      if (tc.type === "function" && name) payload.tool_choice = { type: "function", name: String(name) };
      else payload.tool_choice = "auto";
    } else {
      payload.tool_choice = "auto";
    }
  } else if (Array.isArray(payload.tools) && payload.tools.length) {
    payload.tool_choice = "auto";
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Console fetch handling
// ---------------------------------------------------------------------------
function consoleError(message, type = "upstream_error", code = "console_error") {
  return { error: { message: String(message || "Grok Console error").slice(0, 500), type, code } };
}

function errorTypeFor(status) {
  if (status === 400 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status === 503) return "overloaded_error";
  return "server_error";
}

async function rawConsoleRequest(st, { method = "POST", path, bodyText, stream, access, apiKeyId, referer }) {
  const url = `${CONSOLE_BASE}${path}`;
  const iat = Math.floor((Date.now() + st.skewMs) / 1000);
  const proof = dpopProof(st.key, { method, url, accessToken: access, iat });
  const headers = {
    "Content-Type": "application/json",
    Accept: "*/*",
    "x-cluster": "https://us-east-1.api.x.ai",
    [CONSOLE_API_KEY_HEADER]: apiKeyId,
    Authorization: `DPoP ${access}`,
    DPoP: proof,
    Origin: CONSOLE_ORIGIN,
    Referer: referer || `${CONSOLE_ORIGIN}/`,
  };
  if (stream) {
    await ensurePage(st);
    const child = startHelper();
    const id = helperNextId++;
    return await new Promise((resolve, reject) => {
      let settled = false;
      let controller = null;
      let status = 0;
      let headersObj = {};
      let errorChunks = [];
      const chunks = [];
      const enqueueText = (text) => {
        if (!text) return;
        if (!controller) chunks.push(text);
        else { try { controller.enqueue(new TextEncoder().encode(text)); } catch {} }
      };
      const finish = (err) => {
        if (settled) return;
        settled = true;
        helperStreams.delete(id);
        if (err) { try { controller?.error(err); } catch {} reject(err); }
      };
      helperStreams.set(id, {
        onHead: (head) => {
          status = head.status;
          headersObj = head.headers || {};
          if (status >= 200 && status < 300) {
            const streamObj = new ReadableStream({
              start(ctl) {
                controller = ctl;
                for (const c of chunks.splice(0)) { try { ctl.enqueue(new TextEncoder().encode(c)); } catch {} }
              },
              cancel() { try { child.stdin.write(JSON.stringify({ id: "cancel", op: "close", accountKey: st.accountKey }) + "\n"); } catch {} },
            });
            if (!settled) {
              settled = true;
              resolve({ status, headers: headersObj, body: streamObj, errorText: "" });
            }
          }
        },
        onChunk: (data) => {
          if (status >= 200 && status < 300) {
            if (!settled) chunks.push(data);
            else enqueueText(data);
          } else errorChunks.push(data);
        },
        onEnd: () => {
          if (status >= 200 && status < 300) {
            if (settled) { try { controller?.close(); } catch {} }
            else {
              const body = new ReadableStream({ start(ctl) { for (const c of chunks) ctl.enqueue(new TextEncoder().encode(c)); ctl.close(); } });
              settled = true;
              resolve({ status, headers: headersObj, body, errorText: "" });
            }
          } else {
            if (!settled) {
              settled = true;
              helperStreams.delete(id);
              resolve({ status, headers: headersObj, body: null, errorText: errorChunks.join("") });
            }
          }
        },
        onError: (message) => {
          if (!settled) {
            settled = true;
            helperStreams.delete(id);
            reject(new PoolError(sanitizeUpstreamMessage(message) || "Console 流请求失败", "upstream", 502));
          } else {
            try { controller?.error(new Error(sanitizeUpstreamMessage(message) || "Console 流请求失败")); } catch {}
          }
        },
      });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          helperStreams.delete(id);
          reject(new PoolError("Console 流请求超时", "timeout", 504));
        }
      }, 180000);
      // don't keep helperStreams listener waiting forever on our timer mismatch
      helperStreams.get(id).onEnd = ((orig) => () => { clearTimeout(timer); orig(); })(helperStreams.get(id).onEnd);
      child.stdin.write(JSON.stringify({
        id,
        op: "request",
        stream: true,
        rid: id,
        accountKey: st.accountKey,
        method,
        url,
        headers,
        bodyText,
      }) + "\n");
    });
  }
  return await browserRequest(st, {
    method,
    url,
    headers: { ...headers, ...(bodyText !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(bodyText !== undefined ? { bodyText } : {}),
    timeoutMs: 60000,
  });
}

async function ensureAccess(st, auth, saveAuth, { force = false, provisionApiKey = true } = {}) {
  if (force) {
    st.accessToken = "";
    st.tokenExpiresAt = 0;
  }
  const access = await mintDpopToken(st);
  const apiKeyId = await resolveConsoleApiKey(st, auth, saveAuth, { provision: provisionApiKey });
  return { access, apiKeyId };
}

export async function handleConsoleResponsesFetch(request, auth, { saveAuth, provisionApiKey = true } = {}) {
  const sso = String(auth?.metadata?.sso || "").trim();
  if (!sso) {
    return Response.json(consoleError("Grok Console 账号未登录或缺少 SSO", "authentication_error", "not_signed_in"), { status: 401 });
  }
  if (auth?.metadata?.disabled === true) {
    return Response.json(consoleError("该账号已在 Grok 号池中停用", "permission_error", "account_disabled"), { status: 403 });
  }
  let url;
  try { url = new URL(request.url); } catch { url = new URL("https://console.x.ai/v1/responses"); }
  const path = url.pathname.replace(/^\/+/, "");
  if (request.method !== "POST" || !path.endsWith("responses")) {
    return Response.json(consoleError("Grok Console 插件提供 Responses API", "invalid_request_error", "not_found"), { status: 404 });
  }
  let rawText;
  try { rawText = await request.text(); } catch { rawText = ""; }
  let body;
  try { body = JSON.parse(rawText); } catch {
    return Response.json(consoleError("请求 JSON 无效", "invalid_request_error", "bad_request"), { status: 400 });
  }
  const model = resolveModel("grok-console", body?.model || auth?.model || "");
  if (!model) {
    return Response.json(consoleError(`未知的 Grok Console 模型: ${body?.model || ""}`, "invalid_request_error", "model_not_found"), { status: 400 });
  }
  let normalized;
  try { normalized = normalizeConsoleRequestBody(body, model); } catch (err) {
    return Response.json(consoleError(err?.message || "请求无效", "invalid_request_error", "bad_request"), { status: err?.status || 400 });
  }
  const streaming = body.stream === true || normalized.stream === true;
  const bodyText = JSON.stringify(normalized);
  const st = stateFor(sso, { proxy: auth?.metadata?.proxy || "" });
  let forceToken = false;
  let forceKey = false;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let access = "";
    let apiKeyId = "";
    try {
      ({ access, apiKeyId } = await ensureAccess(st, auth, saveAuth, {
        force: forceToken,
        provisionApiKey,
      }));
    } catch (err) {
      const status = err?.status || 502;
      return Response.json(consoleError(sanitizeUpstreamMessage(err?.message) || "Grok Console 认证失败", errorTypeFor(status), err?.code || "console_auth"), { status });
    }
    try {
      const result = await rawConsoleRequest(st, {
        method: "POST",
        path: "/responses",
        bodyText,
        stream: streaming,
        access,
        apiKeyId,
        referer: st.pageUrl && st.pageUrl.startsWith("https://console.x.ai") ? st.pageUrl : `${CONSOLE_ORIGIN}/`,
      });
      if (result.status === 401 && attempt < 2) {
        forceToken = true;
        forceKey = false;
        continue;
      }
      if ((result.status === 429 || result.status === 403) && attempt < 2) {
        const errText = streaming ? result.errorText : result.text;
        const lower = String(errText || "").toLowerCase();
        if (lower.includes("provision an api key") || lower.includes("not the owner")) {
          // Cached apiKeyId no longer belongs to this team: resolve a new one once.
          st.apiKeyId = "";
          forceKey = true;
          if (forceKey && auth?.metadata) auth.metadata.apiKeyId = "";
          // mark to skip stored metadata key next attempt
          if (saveAuth) await saveAuth({ apiKeyId: "", clearApiKey: true });
          continue;
        }
      }
      if (result.status >= 200 && result.status < 300) {
        if (streaming) {
          return new Response(result.body, {
            status: result.status,
            headers: {
              "Content-Type": result.headers?.["content-type"] || "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
            },
          });
        }
        return new Response(result.text || "", {
          status: result.status,
          headers: {
            "Content-Type": result.headers?.["content-type"] || "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
      // upstream error response
      const errBody = streaming ? result.errorText : result.text;
      const type = errorTypeFor(result.status);
      const message = sanitizeUpstreamMessage(errBody) || `Grok Console 上游返回 HTTP ${result.status}`;
      return Response.json(consoleError(message, type, result.status === 401 ? "unauthorized" : "console_upstream"), {
        status: result.status,
        ...(result.headers?.["retry-after"] ? { headers: { "Retry-After": result.headers["retry-after"] } } : {}),
      });
    } catch (err) {
      lastError = err;
      if (err?.status === 401 && attempt < 2) { forceToken = true; continue; }
      break;
    }
  }
  const status = lastError?.status || 502;
  return Response.json(consoleError(sanitizeUpstreamMessage(lastError?.message) || "Grok Console 请求失败", errorTypeFor(status), lastError?.code || "console_error"), { status });
}

// Validate a Console SSO at import: a valid grok.com session that is linked
// to Cursor/Console (cursorMerged=true). Inference availability is confirmed
// on the first request.
export async function validateConsoleSso(sso, options = {}) {
  const session = await fetchWebSession(sso, { ...options, fresh: true });
  if (!session.cursorMerged) {
    throw new PoolError("该 SSO 已登录 Grok Web，但未关联 Grok Console（cursorMerged=false）", "unlinked", 400);
  }
  return session;
}

export { CONSOLE_BASE };

export async function shutdownConsoleHelper() {
  try {
    if (helper) {
      helper.stdin.write(JSON.stringify({ id: "shutdown", op: "shutdown" }) + "\n");
      setTimeout(() => { try { helper?.kill?.(); } catch {} }, 1500);
    }
  } catch {}
  helper = null;
  for (const st of accountStates.values()) {
    st.opened = false;
  }
}
