// Grok Web SSO -> Grok Build OAuth (xAI device flow), using only Node built-ins.
// Mirrors grok2api's backend/internal/infra/provider/web/sso_build.go.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveWithBrowser } from "./browser-approve.mjs";

export const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const SCOPE =
  "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write";
const DEVICE_URL = "https://auth.x.ai/oauth2/device/code";
const VERIFY_URL = "https://auth.x.ai/oauth2/device/verify";
const APPROVE_URL = "https://auth.x.ai/oauth2/device/approve";
const TOKEN_URL = "https://auth.x.ai/oauth2/token";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const MAX_BODY = 2 << 20;

const CONSENT_TOKEN_JSON_RE =
  /\\?["']?(?:consentToken|consent_token)\\?["']?\s*[:=]\s*\\?["'](eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\\?["']/i;

export class FlowError extends Error {
  constructor(message, code = "error") {
    super(message);
    this.code = code;
  }
}
export class Unauthorized extends FlowError {
  constructor(message = "SSO token not accepted") {
    super(message, "unauthorized");
  }
}
export class BrowserVerificationRequired extends FlowError {
  constructor(message = "xAI requires interactive browser verification") {
    super(message, "browser_verification");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeXaiUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || !u.hostname) return false;
    const host = u.hostname.toLowerCase();
    return host === "x.ai" || host.endsWith(".x.ai");
  } catch {
    return false;
  }
}

export function normalizeSso(value) {
  value = String(value ?? "").trim();
  if (value.toLowerCase().startsWith("sso=")) value = value.slice(4).trim();
  const cut = value.indexOf(";");
  if (cut >= 0) value = value.slice(0, cut).trim();
  return value.replace(/[\r\n\x00]/g, "");
}

export function parseInputLine(line) {
  const raw = String(line ?? "").trim();
  if (!raw || raw.startsWith("#")) return { hint: "", sso: "" };
  let parts;
  if (raw.includes("|")) parts = raw.split("|").map((s) => s.trim());
  else if (/-{3,}/.test(raw)) parts = raw.split(/-{3,}/).map((s) => s.trim());
  else parts = [raw];
  parts = parts.filter(Boolean);
  if (!parts.length) return { hint: "", sso: "" };
  if (parts.length === 1) return { hint: "", sso: normalizeSso(parts[0]) };
  return { hint: parts[0], sso: normalizeSso(parts[parts.length - 1]) };
}

function cookieHeader(jar) {
  return Object.keys(jar)
    .sort()
    .map((k) => `${k}=${jar[k]}`)
    .join("; ");
}

function captureCookies(jar, headers) {
  const setCookies = headers["set-cookie"];
  if (!setCookies) return;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  for (const line of list) {
    const first = String(line || "").split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || name.length > 128 || value.length > 16384) continue;
    if (/max-age=0\b|max-age=-/i.test(line)) delete jar[name];
    else jar[name] = value;
  }
}

function rawRequest(method, url, { form, headers = {}, jar, timeoutMs = 30000, proxy = "" } = {}) {
  return new Promise((resolve, reject) => {
    let dir;
    try {
      dir = mkdtempSync(join(tmpdir(), "grok-batch-"));
    } catch (e) {
      reject(new FlowError(`tmpdir: ${e?.message || e}`));
      return;
    }
    const headerFile = join(dir, "h");
    const bodyFile = join(dir, "b");
    const args = [
      "-sS",
      "--max-time",
      String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      "-D",
      headerFile,
      "-o",
      bodyFile,
      "-w",
      "%{http_code}",
      "-X",
      method,
      "-A",
      UA,
      "-H",
      "Accept-Encoding: identity",
    ];
    const reqHeaders = { ...headers };
    if (jar && Object.keys(jar).length) reqHeaders.Cookie = cookieHeader(jar);
    let body = null;
    if (form) {
      body = new URLSearchParams(form).toString();
      reqHeaders["Content-Type"] = "application/x-www-form-urlencoded";
    }
    for (const [k, v] of Object.entries(reqHeaders)) args.push("-H", `${k}: ${v}`);
    if (body != null) args.push("--data-raw", body);
    if (proxy) args.push("-x", proxy);
    args.push(url);
    let err = "";
    let out = "";
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
      reject(new FlowError(`curl spawn failed: ${e?.message || e}`));
    });
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new FlowError(`curl failed: ${err.trim() || code}`);
        const status = Number(out.trim()) || 0;
        const rawHeaders = readFileSync(headerFile, "utf8");
        const bodyText = readFileSync(bodyFile, "utf8");
        if (Buffer.byteLength(bodyText) > MAX_BODY) throw new FlowError("xAI OAuth response too large");
        const parsed = {};
        const setCookies = [];
        for (const line of rawHeaders.split(/\r?\n/)) {
          const idx = line.indexOf(":");
          if (idx <= 0) continue;
          const key = line.slice(0, idx).trim().toLowerCase();
          const value = line.slice(idx + 1).trim();
          if (key === "set-cookie") setCookies.push(value);
          else parsed[key] = value;
        }
        captureCookies(jar || {}, { "set-cookie": setCookies });
        resolve({ status, headers: parsed, body: bodyText });
      } catch (e) {
        reject(e instanceof FlowError ? e : new FlowError(String(e?.message || e)));
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    });
  });
}

function redirectState(url) {
  if (!safeXaiUrl(url)) return "";
  let path;
  try {
    path = new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
  if (path === "/oauth2/device/consent") return "consent";
  if (path === "/oauth2/device/done") return "done";
  if (path === "/sign-in" || path === "/sign-up") return "sign-in";
  return "";
}

async function requestFollow(method, url, { form = null, follow = true, jar, extraHeaders = {}, timeoutMs = 30000, proxy = "" } = {}) {
  let currentUrl = url;
  let currentMethod = method;
  let currentForm = form;
  for (let i = 0; i <= 8; i++) {
    if (!safeXaiUrl(currentUrl)) throw new FlowError("unsafe xAI URL");
    const headers = {
      Accept: "application/json, text/html;q=0.9, */*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      ...extraHeaders,
    };
    if (currentMethod === "GET" && redirectState(currentUrl) === "consent") {
      Object.assign(headers, {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        Referer: "https://auth.x.ai/",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "same-site",
        "Upgrade-Insecure-Requests": "1",
      });
    }
    const res = await rawRequest(currentMethod, currentUrl, {
      form: currentForm,
      headers,
      jar,
      timeoutMs,
      proxy,
    });
    if (res.status < 300 || res.status > 399) return { status: res.status, url: currentUrl, body: res.body };
    const location = String(res.headers.location || "").trim();
    if (!location) throw new FlowError("xAI OAuth redirect without Location");
    const nextUrl = new URL(location, currentUrl).toString();
    if (!safeXaiUrl(nextUrl)) throw new FlowError("xAI OAuth redirected to untrusted URL");
    if (!follow) return { status: res.status, url: nextUrl, body: res.body };
    currentUrl = nextUrl;
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
      currentMethod = "GET";
      currentForm = null;
    }
  }
  throw new FlowError("too many xAI OAuth redirects");
}

function decodeClaims(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) return {};
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    const data = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function claimStr(claims, key) {
  const v = claims[key];
  return typeof v === "string" ? v.trim() : "";
}

function extractConsent(body) {
  const html = String(body || "");
  const inputs = {};
  const tagRe = /<input\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[0];
    const nameMatch = tag.match(/\bname\s*=\s*["']([^"']*)["']/i);
    if (!nameMatch) continue;
    const valueMatch = tag.match(/\bvalue\s*=\s*["']([^"']*)["']/i);
    inputs[nameMatch[1].trim()] = valueMatch ? valueMatch[1].trim() : "";
  }
  let token = inputs.consent_token || "";
  const userCode = inputs.user_code || "";
  if (!token) {
    const jm = html.match(CONSENT_TOKEN_JSON_RE);
    if (jm) token = jm[1];
  }
  return { token, userCode };
}

async function pollToken(jar, deviceCode, interval, expiresIn, timeoutMs, proxy = "") {
  let wait = 1;
  const deadline = Date.now() + Math.min(expiresIn, 75) * 1000;
  while (Date.now() < deadline) {
    await sleep(wait * 1000);
    const res = await requestFollow("POST", TOKEN_URL, {
      jar,
      timeoutMs,
      proxy,
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        device_code: deviceCode,
      },
    });
    let payload;
    try {
      payload = JSON.parse(res.body);
    } catch {
      throw new FlowError("bad xAI token response");
    }
    if (res.status >= 200 && res.status < 300 && payload.access_token) return payload;
    const err = payload.error;
    if (err === "authorization_pending") {
      wait = Math.max(1, interval);
      continue;
    }
    if (err === "slow_down") {
      wait += 5;
      continue;
    }
    if (err === "access_denied" || err === "expired_token") {
      throw new FlowError(`xAI authorization ${err}`);
    }
    throw new FlowError(`xAI token failed (${res.status}): ${payload.error_description || err || res.status}`);
  }
  throw new FlowError("xAI device flow polling timed out");
}

export async function convertSso(hint, sso, { timeoutMs = 90000, proxy = "", timezone = "" } = {}) {
  if (!sso) throw new Unauthorized("empty SSO token");
  const jar = { sso, "sso-rw": sso };
  const reqOpts = { jar, timeoutMs: Math.min(timeoutMs, 30000), proxy };

  const devRes = await requestFollow("POST", DEVICE_URL, {
    ...reqOpts,
    form: { client_id: CLIENT_ID, scope: SCOPE },
  });
  if (devRes.status < 200 || devRes.status >= 300) {
    throw new FlowError(`xAI device flow start failed: HTTP ${devRes.status}`);
  }
  let device;
  try {
    device = JSON.parse(devRes.body);
  } catch {
    throw new FlowError("bad xAI device flow response");
  }
  const deviceCode = device.device_code || "";
  const userCode = device.user_code || "";
  if (!deviceCode || !userCode) throw new FlowError("xAI device flow response missing codes");
  const interval = Number(device.interval) > 0 ? Number(device.interval) : 5;
  const expiresIn = Number(device.expires_in) > 0 ? Number(device.expires_in) : 1800;

  const approval = await approveWithBrowser(userCode, sso, {
    timeoutMs: Math.min(timeoutMs, 60000),
    proxy,
    timezone,
  });
  if (approval.code === "unauthorized") {
    throw new Unauthorized(approval.error || "SSO token landed on sign-in");
  }
  if (approval.code === "browser_verification") {
    const err = new BrowserVerificationRequired("SSO 有效，但 xAI 要求在浏览器里手动确认");
    err.userCode = userCode;
    err.deviceCode = deviceCode;
    err.deviceUrl = `https://accounts.x.ai/oauth2/device/consent?user_code=${encodeURIComponent(userCode)}`;
    throw err;
  }
  if (!approval.ok) {
    throw new FlowError(approval.error || "browser approval failed");
  }

  const token = await pollToken(jar, deviceCode, interval, expiresIn, timeoutMs, proxy);
  return recordFromToken(token, hint);
}

function recordFromToken(token, hint = "") {
  const access = token.access_token || "";
  const refresh = token.refresh_token || "";
  const idToken = token.id_token || "";
  const tokenExpiresIn = Number(token.expires_in) > 0 ? Number(token.expires_in) : 3600;
  const claims = decodeClaims(idToken || access);
  const email = claimStr(claims, "email") || String(hint || "").trim();
  const sub = claimStr(claims, "sub") || claimStr(claims, "principal_id");
  const now = new Date();
  const expired = new Date(now.getTime() + tokenExpiresIn * 1000);
  return {
    accessToken: access,
    refreshToken: refresh,
    idToken,
    tokenType: token.token_type || "Bearer",
    expiresIn: tokenExpiresIn,
    expired: expired.toISOString().replace(/\.\d{3}Z$/, "Z"),
    createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    expiresMs: expired.getTime(),
    email,
    sub,
  };
}

// After the user confirms in their own browser, exchange the device code for tokens.
export async function finishManual(deviceCode, { proxy = "", timeoutMs = 20000, hint = "" } = {}) {
  if (!deviceCode) throw new FlowError("device code 已失效，请重新导入");
  const token = await pollToken({}, deviceCode, 2, Math.max(5, Math.ceil(timeoutMs / 1000)), timeoutMs, proxy);
  return recordFromToken(token, hint);
}
