// Shared helpers for the Grok Web / Grok Console provider plugins.
// Never log or return SSO tokens: only emails, key names and summaries.
import { createHash } from "node:crypto";

export const WEB_PROVIDER = "grok-web";
export const CONSOLE_PROVIDER = "grok-console";
export const POOL_PROVIDERS = new Set([WEB_PROVIDER, CONSOLE_PROVIDER]);

export class PoolError extends Error {
  constructor(message, code = "error", status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function providerOfKey(key) {
  return String(key || "").split("#")[0];
}

// Only a syntactically valid, non-empty address is an email identity. Values
// such as the historical fallback accountId "Grok" must never become an
// identity key or merge unrelated SSO accounts.
export function normalizeEmail(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!s || s.length > 254 || /[\u0000-\u0020\u007f]/.test(s)) return "";
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@") || at === s.length - 1) return "";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (!local || !domain || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return "";
  return s;
}

export function stableAccountId(value) {
  const s = String(value ?? "").trim();
  return s && s.length <= 512 && !/[\u0000-\u001f\u007f]/.test(s) ? s : "";
}

export function isProviderKey(provider, key) {
  return key === provider || String(key || "").startsWith(provider + "#");
}

// normalized SSO token: accept `sso=...`, `sso=...; sso-rw=...`, surrounding spaces
export function normalizeSso(value) {
  let s = String(value ?? "").trim();
  if (!s) return "";
  if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, "").trim();
  // If a whole cookie header was pasted, take the sso value.
  const m = s.match(/(?:^|;\s*)sso=([^;\s]+)/i);
  if (m) s = m[1];
  else {
    s = s.replace(/^sso(?:-rw)?=/i, "").trim();
    const cut = s.indexOf(";");
    if (cut >= 0) s = s.slice(0, cut).trim();
  }
  s = s.replace(/[\r\n\x00]/g, "").trim();
  return s;
}

// parse one line of `account|password|sso` (also ---- / --- separators), or a bare SSO token
export function parseInputLine(line) {
  const raw = String(line ?? "").trim();
  if (!raw || raw.startsWith("#")) return { hint: "", sso: "" };
  let parts;
  if (raw.includes("|")) parts = raw.split("|").map((x) => x.trim());
  else if (/-{3,}/.test(raw)) parts = raw.split(/-{3,}/).map((x) => x.trim());
  else parts = [raw];
  parts = parts.filter(Boolean);
  if (!parts.length) return { hint: "", sso: "" };
  if (parts.length === 1) return { hint: "", sso: normalizeSso(parts[0]) };
  return { hint: parts[0], sso: normalizeSso(parts[parts.length - 1]) };
}

export function parseImportText(text) {
  const lines = String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const { hint, sso } = parseInputLine(lines[i]);
    if (!sso) continue;
    out.push({ line: i + 1, hint, sso });
  }
  return out;
}

export function hashSso(sso) {
  return createHash("sha256").update(String(sso || ""), "utf8").digest("hex");
}

export function slotFor(provider, email, sso) {
  const seed = email ? `${provider}:${String(email).trim().toLowerCase()}` : `${provider}:${hashSso(sso)}`;
  return createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 12);
}

export function maskEmail(email) {
  const s = String(email || "").trim();
  if (!s) return "";
  const at = s.indexOf("@");
  if (at <= 0) return s.slice(0, 2) + "***";
  return `${s.slice(0, Math.min(2, at))}***${s.slice(at)}`;
}

export function safeErrorMessage(err) {
  const msg = String(err?.message || err || "unknown error");
  // Defensive: strip JWT-like or long token-like substrings from messages.
  return msg
    .replace(/sso(?:-rw)?=[^;\s]+/gi, "sso=<redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<token>")
    .slice(0, 400);
}

export function extractErrorMessage(body, fallback = "upstream error") {
  if (!body) return fallback;
  if (typeof body === "object") {
    return String(body?.error?.message || body?.message || body?.error || fallback).slice(0, 500);
  }
  const text = String(body);
  try {
    const j = JSON.parse(text);
    return String(j?.error?.message || j?.message || j?.error || text).slice(0, 500);
  } catch {
    const plain = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return (plain || fallback).slice(0, 500);
  }
}

export function estimateTokens(text) {
  const s = String(text || "");
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / 3));
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function sanitizeUpstreamMessage(input) {
  if (!input) return "";
  let text = "";
  if (typeof input === "object") {
    text = String(input?.error?.message || input?.message || input?.error || "");
  } else {
    const raw = String(input);
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object") text = String(j?.error?.message || j?.message || j?.error || raw);
      else text = raw;
    } catch {
      text = raw;
    }
  }
  text = text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = safeErrorMessage(text);
  return text.slice(0, 400);
}
